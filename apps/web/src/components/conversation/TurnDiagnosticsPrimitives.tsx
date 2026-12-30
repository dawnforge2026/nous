import type { ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  OctagonX,
  ShieldAlert,
} from "lucide-react";
import {
  formatPolicyRejectionLabel,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import "../../styles/stage-composer-craft3.css";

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
 * partial-text classification shared by both main `ConversationTurnBlock` and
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
  itemTestId: string;
}

export function TurnPolicyRejectionList({
  policyRejections,
  itemTestId,
}: TurnPolicyRejectionListProps) {
  if (policyRejections.length === 0) return null;

  return (
    <div className="nous-turn-policy-list">
      {policyRejections.map((rej, idx) => (
        <div
          key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
          data-testid={itemTestId}
          className="nous-turn-policy-item"
        >
          <div className="nous-turn-policy-item-head">
            <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
              {formatPolicyRejectionLabel(rej.reason)}
            </span>
            <span className="mono nous-turn-policy-code">{rej.reason}</span>
            {rej.toolName && (
              <span className="mono" style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                · {rej.toolName}
              </span>
            )}
          </div>
          {rej.summary && <div className="mono nous-turn-policy-summary">{rej.summary}</div>}
          {rej.matchedPath && (
            <div className="mono nous-turn-policy-path">受保护路径：{rej.matchedPath}</div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface TurnPolicyInlineNoticeProps {
  policyRejections: readonly PolicyRejectionRecord[];
  noticeTestId?: string;
  itemTestId?: string;
  actions?: ReactNode;
}

export function TurnPolicyInlineNotice({
  policyRejections,
  noticeTestId = "turn-policy-inline-notice",
  itemTestId = "turn-policy-rejection-item",
  actions,
}: TurnPolicyInlineNoticeProps) {
  if (policyRejections.length === 0) return null;

  return (
    <div className="nous-turn-policy-inline-notice" data-testid={noticeTestId}>
      <div className="nous-turn-policy-inline-head">
        <ShieldAlert size={13} style={{ flexShrink: 0 }} />
        <span>本轮有 {policyRejections.length} 次工具调用触发安全策略拦截</span>
      </div>
      <div className="nous-turn-policy-inline-list">
        {policyRejections.map((rej, idx) => (
          <div
            key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
            data-testid={itemTestId}
            className="nous-turn-policy-inline-item"
          >
            <span style={{ fontWeight: 600 }}>{formatPolicyRejectionLabel(rej.reason)}</span>
            <span className="mono nous-turn-policy-code">{rej.reason}</span>
            {rej.toolName && <span className="mono">· {rej.toolName}</span>}
            {rej.summary && <span className="mono nous-turn-policy-summary">{rej.summary}</span>}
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
  testId: string;
  policyItemTestId: string;
  policyFooter?: ReactNode;
  toolErrorHint?: string;
}

export function TurnEmptyDiagnosticCard({
  kind,
  policyRejections,
  stopReason,
  testId,
  policyItemTestId,
  policyFooter,
  toolErrorHint = "你可以展开上方工具详情查看报错输出，或点击下方「重试」重新执行。",
}: TurnEmptyDiagnosticCardProps) {
  return (
    <div
      data-testid={testId}
      data-diagnostic-kind={kind}
      className={
        kind === "empty"
          ? "nous-turn-diagnostic-card"
          : "nous-turn-diagnostic-card nous-turn-diagnostic-card--warn"
      }
    >
      {kind === "policy_rejection" ? (
        <>
          <div className="nous-turn-diagnostic-title nous-turn-diagnostic-title--warn">
            <ShieldAlert size={14} style={{ flexShrink: 0 }} />
            <span>触发安全策略拦截，本轮提前结束且未返回正文回复</span>
          </div>
          <TurnPolicyRejectionList
            policyRejections={policyRejections}
            itemTestId={policyItemTestId}
          />
          {policyFooter ?? (
            <div className="nous-turn-diagnostic-hint">
              你可以展开上方工具执行记录排查详情，或在调整指令与目录权限后点击下方「重试」。
            </div>
          )}
        </>
      ) : kind === "tool_error" ? (
        <>
          <div className="nous-turn-diagnostic-title nous-turn-diagnostic-title--warn">
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>本轮因工具执行报错提前结束，未返回正文回复</span>
          </div>
          <div className="nous-turn-diagnostic-hint">{toolErrorHint}</div>
        </>
      ) : (
        <div className="nous-turn-diagnostic-title">
          <Info size={14} style={{ flexShrink: 0 }} />
          <span>本轮执行已结束，未返回正文内容</span>
          {stopReason && <span className="mono nous-turn-policy-code">{stopReason}</span>}
        </div>
      )}
    </div>
  );
}

export interface TurnPreservedPartialCardProps {
  partialText: string;
  eventId: string;
  theme: "light" | "dark";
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
  testId,
  badgeTestId,
  copyBtnTestId,
  copied,
  onCopy,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: TurnPreservedPartialCardProps) {
  return (
    <div data-testid={testId} className="nous-turn-partial-card">
      <div className="nous-turn-partial-head">
        <span data-testid={badgeTestId} className="nous-turn-partial-badge">
          <AlertTriangle size={12} style={{ flexShrink: 0 }} />
          <span>异常中断前已输出内容（部分回复）</span>
        </span>
        <button
          type="button"
          data-testid={copyBtnTestId}
          className="ui-btn ui-btn-ghost ui-btn-xs"
          onClick={onCopy}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <div className="nous-assistant-body">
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
  testId: string;
  action?: ReactNode;
}

export function TurnErrorBanner({
  code,
  message,
  fallbackMessage = "执行失败",
  testId,
  action,
}: TurnErrorBannerProps) {
  return (
    <div data-testid={testId} className="nous-turn-error-banner">
      <span style={{ minWidth: 0, flex: "1 1 auto" }}>
        {code && message ? (
          <>
            <strong>执行异常 ({code})：</strong>
            {message}
          </>
        ) : (
          message || code || fallbackMessage
        )}
      </span>
      {action}
    </div>
  );
}

export interface TurnCancelledNoticeProps {
  testId?: string;
  label?: string;
  action?: ReactNode;
}

export function TurnCancelledNotice({
  testId,
  label = "本轮执行已中止",
  action,
}: TurnCancelledNoticeProps) {
  return (
    <div data-testid={testId} className="nous-turn-cancelled-notice">
      <OctagonX size={13} style={{ flexShrink: 0 }} />
      <span>{label}</span>
      {action}
    </div>
  );
}
