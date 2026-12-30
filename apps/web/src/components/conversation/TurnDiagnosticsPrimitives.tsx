import { useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Info,
  Loader2,
  OctagonX,
  ShieldAlert,
  Wrench,
} from "lucide-react";
import {
  formatPolicyRejectionLabel,
  type ConversationTurn,
  type ToolExecutionStep,
} from "../../lib/chat-stream.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";

export type PolicyRejectionRecord = NonNullable<
  NonNullable<ConversationTurn["assistantFinal"]>["policyRejections"]
>[number];

export type TurnDiagnosticKind = "policy_rejection" | "tool_error" | "empty";

export interface TurnRenderDiagnostics {
  policyRejections: PolicyRejectionRecord[];
  hasSettledFinalArtifacts: boolean;
  hasErroredTools: boolean;
  isEmptySettledFinal: boolean;
  emptyDiagnosticKind: TurnDiagnosticKind;
  preservedPartialText: string | null;
  hasL0Denial: boolean;
}

/**
 * Single source of truth for turn-level diagnostic, policy-rejection, and interrupted
 * partial-text classification shared by both main `ConversationTurnBlock` and compact
 * `SidechatTurnItem`.
 */
export function resolveTurnRenderDiagnostics(
  turn: ConversationTurn,
  opts: { isStreaming: boolean; hasSettledFinalText: boolean },
): TurnRenderDiagnostics {
  const policyRejections = turn.assistantFinal?.policyRejections ?? [];
  const hasSettledFinalArtifacts = Boolean(
    turn.assistantFinal?.artifacts && turn.assistantFinal.artifacts.length > 0,
  );
  const hasErroredTools = turn.tools.some((t) => Boolean(t.isError) || t.status === "error");
  const isEmptySettledFinal = Boolean(
    !opts.isStreaming &&
      turn.assistantFinal &&
      !opts.hasSettledFinalText &&
      !hasSettledFinalArtifacts &&
      !turn.error &&
      !turn.cancelled,
  );
  const emptyDiagnosticKind: TurnDiagnosticKind =
    policyRejections.length > 0
      ? "policy_rejection"
      : hasErroredTools
        ? "tool_error"
        : "empty";

  const preservedPartialText =
    !opts.isStreaming &&
    !turn.assistantFinal &&
    turn.error?.partialText &&
    turn.error.partialText.trim().length > 0
      ? turn.error.partialText
      : null;

  const hasL0Denial = policyRejections.some((r) => {
    const code = r.reason.trim().toLowerCase();
    return code === "l0_write_or_exec_denied" || code === "l0_write_denied";
  });

  return {
    policyRejections,
    hasSettledFinalArtifacts,
    hasErroredTools,
    isEmptySettledFinal,
    emptyDiagnosticKind,
    preservedPartialText,
    hasL0Denial,
  };
}

export interface TurnPolicyRejectionListProps {
  policyRejections: readonly PolicyRejectionRecord[];
  variant: "standard" | "compact";
  itemTestId: string;
}

export function TurnPolicyRejectionList({
  policyRejections,
  variant,
  itemTestId,
}: TurnPolicyRejectionListProps) {
  if (policyRejections.length === 0) return null;

  if (variant === "compact") {
    return (
      <div className="sidechat-diagnostic-list">
        {policyRejections.map((rej, idx) => (
          <div
            key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
            data-testid={itemTestId}
            className="sidechat-diagnostic-item"
          >
            <div className="sidechat-diagnostic-item-head">
              <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                {formatPolicyRejectionLabel(rej.reason)}
              </span>
              <span className="mono sidechat-policy-code">{rej.reason}</span>
              {rej.toolName && (
                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                  · {rej.toolName}
                </span>
              )}
            </div>
            {rej.summary && <div className="mono sidechat-policy-summary">{rej.summary}</div>}
            {rej.matchedPath && (
              <div
                className="mono"
                style={{ fontSize: 10.5, color: "var(--text-muted)", wordBreak: "break-all" }}
              >
                受保护路径：{rej.matchedPath}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {policyRejections.map((rej, idx) => (
        <div
          key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
          data-testid={itemTestId}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
            padding: "6px 9px",
            borderRadius: 8,
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            fontSize: 12,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
            }}
          >
            <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
              {formatPolicyRejectionLabel(rej.reason)}
            </span>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                padding: "1px 6px",
                borderRadius: 999,
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-hairline)",
                color: "var(--text-muted)",
              }}
            >
              {rej.reason}
            </span>
            {rej.toolName && (
              <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                · {rej.toolName}
              </span>
            )}
          </div>
          {rej.summary && (
            <div
              className="mono"
              style={{
                fontSize: 11.5,
                color: "var(--text-secondary)",
                wordBreak: "break-word",
              }}
            >
              {rej.summary}
            </div>
          )}
          {rej.matchedPath && (
            <div
              className="mono"
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
                wordBreak: "break-all",
              }}
            >
              受保护路径：{rej.matchedPath}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface TurnPolicyInlineNoticeProps {
  policyRejections: readonly PolicyRejectionRecord[];
  variant: "standard" | "compact";
  noticeTestId?: string;
  itemTestId?: string;
  actions?: ReactNode;
}

export function TurnPolicyInlineNotice({
  policyRejections,
  variant,
  noticeTestId = "turn-policy-inline-notice",
  itemTestId = "turn-policy-rejection-item",
  actions,
}: TurnPolicyInlineNoticeProps) {
  if (policyRejections.length === 0) return null;

  return (
    <div
      className={variant === "compact" ? "sidechat-policy-inline-notice" : undefined}
      data-testid={noticeTestId}
      style={
        variant === "standard"
          ? {
              display: "flex",
              flexDirection: "column",
              gap: 6,
              padding: "8px 11px",
              borderRadius: 9,
              border: "1px solid color-mix(in srgb, var(--status-warn) 36%, var(--border-hairline))",
              background: "color-mix(in srgb, var(--status-warn) 7%, var(--bg-subtle))",
              fontSize: 11.5,
              color: "var(--text-secondary)",
            }
          : undefined
      }
    >
      <div
        className={variant === "compact" ? "sidechat-policy-inline-head" : undefined}
        style={
          variant === "standard"
            ? { display: "flex", alignItems: "center", gap: 6, color: "var(--status-warn)", fontWeight: 600 }
            : undefined
        }
      >
        <ShieldAlert size={variant === "compact" ? 12 : 13} style={{ flexShrink: 0 }} />
        <span>本轮有 {policyRejections.length} 次工具调用触发安全策略拦截</span>
      </div>
      <div
        className={variant === "compact" ? "sidechat-policy-inline-list" : undefined}
        style={variant === "standard" ? { display: "flex", flexDirection: "column", gap: 4 } : undefined}
      >
        {policyRejections.map((rej, idx) => (
          <div
            key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
            data-testid={itemTestId}
            className={variant === "compact" ? "sidechat-policy-inline-item" : undefined}
            style={
              variant === "standard"
                ? { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }
                : undefined
            }
          >
            <span style={{ fontWeight: 600 }}>{formatPolicyRejectionLabel(rej.reason)}</span>
            <span className="mono sidechat-policy-code">{rej.reason}</span>
            {rej.toolName && <span className="mono">· {rej.toolName}</span>}
            {rej.summary && <span className="mono sidechat-policy-summary">{rej.summary}</span>}
          </div>
        ))}
      </div>
      {actions}
    </div>
  );
}

export interface TurnEmptyDiagnosticCardProps {
  kind: TurnDiagnosticKind;
  policyRejections: readonly PolicyRejectionRecord[];
  stopReason?: string | null;
  variant: "standard" | "compact";
  testId: string;
  policyItemTestId: string;
  policyFooter?: ReactNode;
  toolErrorHint?: string;
}

export function TurnEmptyDiagnosticCard({
  kind,
  policyRejections,
  stopReason,
  variant,
  testId,
  policyItemTestId,
  policyFooter,
  toolErrorHint,
}: TurnEmptyDiagnosticCardProps) {
  const isCompact = variant === "compact";
  const resolvedToolErrorHint =
    toolErrorHint ??
    (isCompact
      ? "可展开上方工具记录查看报错详情，或重新发送提问。"
      : "你可以展开上方工具详情查看报错输出，或点击下方「重试」重新执行。");

  return (
    <div
      data-testid={testId}
      data-diagnostic-kind={kind}
      className={
        isCompact
          ? kind === "empty"
            ? "sidechat-diagnostic-card"
            : "sidechat-diagnostic-card sidechat-diagnostic-card--warn"
          : undefined
      }
      style={
        !isCompact
          ? {
              display: "flex",
              flexDirection: "column",
              gap: 7,
              padding: "10px 13px",
              borderRadius: 10,
              border:
                kind === "empty"
                  ? "1px solid var(--border-hairline)"
                  : "1px solid color-mix(in srgb, var(--status-warn) 34%, var(--border-hairline))",
              background:
                kind === "empty"
                  ? "var(--bg-subtle)"
                  : "color-mix(in srgb, var(--status-warn) 7%, var(--bg-subtle))",
              color: "var(--text-secondary)",
              fontSize: 12.5,
              lineHeight: 1.55,
            }
          : undefined
      }
    >
      {kind === "policy_rejection" ? (
        <>
          <div
            className={
              isCompact ? "sidechat-diagnostic-title sidechat-diagnostic-title--warn" : undefined
            }
            style={
              !isCompact
                ? {
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    color: "var(--status-warn)",
                    fontWeight: 600,
                  }
                : undefined
            }
          >
            <ShieldAlert size={isCompact ? 13 : 14} style={{ flexShrink: 0 }} />
            <span>触发安全策略拦截，本轮提前结束且未返回正文回复</span>
          </div>
          <TurnPolicyRejectionList
            policyRejections={policyRejections}
            variant={variant}
            itemTestId={policyItemTestId}
          />
          {policyFooter ?? (
            <div
              className={isCompact ? "sidechat-diagnostic-hint" : undefined}
              style={!isCompact ? { fontSize: 11.5, color: "var(--text-muted)" } : undefined}
            >
              你可以展开上方工具执行记录排查详情，或在调整指令与目录权限后点击下方「重试」。
            </div>
          )}
        </>
      ) : kind === "tool_error" ? (
        <>
          <div
            className={
              isCompact ? "sidechat-diagnostic-title sidechat-diagnostic-title--warn" : undefined
            }
            style={
              !isCompact
                ? {
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    color: "var(--status-warn)",
                    fontWeight: 600,
                  }
                : undefined
            }
          >
            <AlertTriangle size={isCompact ? 13 : 14} style={{ flexShrink: 0 }} />
            <span>本轮因工具执行报错提前结束，未返回正文回复</span>
          </div>
          <div
            className={isCompact ? "sidechat-diagnostic-hint" : undefined}
            style={!isCompact ? { fontSize: 11.5, color: "var(--text-muted)" } : undefined}
          >
            {resolvedToolErrorHint}
          </div>
        </>
      ) : (
        <div
          className={isCompact ? "sidechat-diagnostic-title" : undefined}
          style={
            !isCompact
              ? {
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  color: "var(--text-muted)",
                  flexWrap: "wrap",
                }
              : undefined
          }
        >
          <Info size={isCompact ? 13 : 14} style={{ flexShrink: 0 }} />
          <span>本轮执行已结束，未返回正文内容</span>
          {stopReason && (
            <span
              className={isCompact ? "mono sidechat-policy-code" : "mono"}
              style={
                !isCompact
                  ? {
                      fontSize: 10.5,
                      padding: "1px 6px",
                      borderRadius: 999,
                      background: "var(--bg-surface)",
                      border: "1px solid var(--border-hairline)",
                      color: "var(--text-faint)",
                    }
                  : undefined
              }
            >
              {stopReason}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface TurnPreservedPartialCardProps {
  partialText: string;
  eventId: string;
  theme: "light" | "dark";
  variant: "standard" | "compact";
  testId: string;
  badgeTestId?: string;
  copyBtnTestId: string;
  copied: boolean;
  onCopy: () => void;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
}

export function TurnPreservedPartialCard({
  partialText,
  eventId,
  theme,
  variant,
  testId,
  badgeTestId,
  copyBtnTestId,
  copied,
  onCopy,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: TurnPreservedPartialCardProps) {
  const isCompact = variant === "compact";

  return (
    <div
      data-testid={testId}
      className={isCompact ? "sidechat-partial-output-box" : undefined}
      style={
        !isCompact
          ? {
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "10px 13px",
              borderRadius: 10,
              border:
                "1px solid color-mix(in srgb, var(--status-warn) 30%, var(--border-hairline))",
              background: "color-mix(in srgb, var(--status-warn) 5%, var(--bg-subtle))",
            }
          : undefined
      }
    >
      <div
        className={isCompact ? "sidechat-partial-output-head" : undefined}
        style={
          !isCompact
            ? {
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }
            : undefined
        }
      >
        <span
          data-testid={badgeTestId}
          className={isCompact ? "sidechat-partial-output-badge" : undefined}
          style={
            !isCompact
              ? {
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: "var(--status-warn)",
                }
              : undefined
          }
        >
          <AlertTriangle size={isCompact ? 11 : 12} style={{ flexShrink: 0 }} />
          <span>异常中断前已输出内容（部分回复）</span>
        </span>
        <button
          type="button"
          data-testid={copyBtnTestId}
          className={isCompact ? "sidechat-msg-action-btn" : "ui-btn ui-btn-ghost ui-btn-xs"}
          onClick={onCopy}
        >
          {copied ? <Check size={isCompact ? 11 : 12} /> : <Copy size={isCompact ? 11 : 12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <div className={isCompact ? undefined : "nous-assistant-body"}>
        <MarkdownRenderer
          content={partialText}
          eventId={eventId}
          theme={theme}
          onFileClick={onOpenFile}
          onWebPreviewClick={onOpenWebPreview}
          linkContext={linkContext}
        />
      </div>
    </div>
  );
}

export interface TurnErrorBannerProps {
  code?: string | null;
  message?: string | null;
  fallbackMessage?: string;
  variant: "standard" | "compact";
  testId: string;
  action?: ReactNode;
}

export function TurnErrorBanner({
  code,
  message,
  fallbackMessage = "执行失败",
  variant,
  testId,
  action,
}: TurnErrorBannerProps) {
  if (variant === "compact") {
    return (
      <div className="sidechat-error-box" data-testid={testId}>
        {message || code || fallbackMessage}
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      style={{
        padding: "10px 13px",
        borderRadius: 10,
        background: "var(--status-danger-bg)",
        color: "var(--status-danger)",
        fontSize: 12.5,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        flexWrap: "wrap",
      }}
    >
      <span>
        <strong>执行异常 ({code})：</strong>
        {message}
      </span>
      {action}
    </div>
  );
}

export interface TurnCancelledNoticeProps {
  variant: "standard" | "compact";
  testId?: string;
  label?: string;
  action?: ReactNode;
}

export function TurnCancelledNotice({
  variant,
  testId,
  label,
  action,
}: TurnCancelledNoticeProps) {
  if (variant === "compact") {
    return (
      <div className="sidechat-diagnostic-card" data-testid={testId}>
        <div className="sidechat-diagnostic-title">
          <Info size={13} style={{ flexShrink: 0 }} />
          <span>{label ?? "本轮生成已取消"}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        padding: "7px 11px",
        borderRadius: 10,
        background: "var(--bg-subtle)",
        border: "1px solid var(--border-hairline)",
        color: "var(--text-muted)",
        fontSize: 12.5,
        alignSelf: "flex-start",
      }}
    >
      <OctagonX size={13} />
      <span>{label ?? "本轮执行已中止"}</span>
      {action}
    </div>
  );
}

export interface TurnCompactToolListProps {
  turnIndex: number;
  tools: readonly ToolExecutionStep[];
  summaryLabel: string;
  summaryTone: "neutral" | "warn";
}

export function TurnCompactToolList({
  turnIndex,
  tools,
  summaryLabel,
  summaryTone,
}: TurnCompactToolListProps) {
  const [expanded, setExpanded] = useState(false);

  if (tools.length === 0) return null;

  return (
    <div>
      <button
        type="button"
        data-testid={`sidechat-tool-pill-${turnIndex}`}
        data-tone={summaryTone}
        className={
          summaryTone === "warn" ? "sidechat-tool-pill sidechat-tool-pill--warn" : "sidechat-tool-pill"
        }
        onClick={() => setExpanded((v) => !v)}
      >
        {summaryTone === "warn" ? <ShieldAlert size={11} /> : <Wrench size={11} />}
        <span>{summaryLabel}</span>
        {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
      </button>
      {expanded && (
        <div className="sidechat-tool-list" data-testid={`sidechat-tool-list-${turnIndex}`}>
          {tools.map((tool) => {
            const isToolError = Boolean(tool.isError) || tool.status === "error";
            const isToolRunning = tool.status === "running";
            const statusText = isToolRunning
              ? "进行中"
              : isToolError
                ? "被拦截/失败"
                : tool.status === "cancelled"
                  ? "已取消"
                  : "完成";
            const errorSnippet =
              isToolError && tool.output?.trim() ? tool.output.trim().slice(0, 280) : "";
            return (
              <div
                key={tool.callId}
                data-testid={`sidechat-tool-row-${tool.callId}`}
                data-status={isToolError ? "error" : tool.status}
                className={
                  isToolError ? "sidechat-tool-row sidechat-tool-row--error" : "sidechat-tool-row"
                }
              >
                <div className="sidechat-tool-row-head">
                  <span
                    className="sidechat-tool-status-badge"
                    data-status={isToolError ? "error" : tool.status}
                  >
                    {isToolRunning ? (
                      <Loader2 size={10} className="nous-spin" />
                    ) : isToolError ? (
                      <AlertTriangle size={10} />
                    ) : (
                      <Check size={10} />
                    )}
                    <span>{statusText}</span>
                  </span>
                  <span className="mono sidechat-tool-name">{tool.label}</span>
                  {tool.detail && (
                    <span className="sidechat-tool-detail" title={tool.detail}>
                      {tool.detail.slice(0, 140)}
                    </span>
                  )}
                </div>
                {errorSnippet && (
                  <div className="mono sidechat-tool-error-output">{errorSnippet}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
