import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  GitBranch,
  Globe,
  Globe2,
  Hand,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import {
  formatIsoToLocalDisplay,
  type BrowserTakeoverEnvelope,
  type DecisionAnsweredEnvelope,
  type GenericSystemEventEnvelope,
  type LifecycleReportEnvelope,
  type ParsedSystemTurnEnvelope,
  type ScheduledWakeupEnvelope,
} from "../../lib/system-turn-envelopes.js";
import { openExternalUrl } from "../../lib/tauri-bridge.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { getChildReportStatusDisplay } from "./ChildReportCard.js";
import { formatClockTime, truncateMarkdownSafely } from "./helpers.js";

export interface SystemEventCardProps {
  envelope: ParsedSystemTurnEnvelope;
  turnIndex: number;
  createdAt: number;
  eventId: string;
  theme: "light" | "dark";
  copyKey: string;
  copiedKey: string | null;
  onCopyText: (key: string, text: string) => Promise<void>;
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}

function getLifecycleVisualMeta(env: LifecycleReportEnvelope): {
  title: string;
  statusLabel: string;
  badgeClass: string;
  accentColor: string;
  icon: "ok" | "rollback" | "error" | "restart";
} {
  const status = env.status.toLowerCase();
  const action = env.action.toLowerCase();
  if (status === "rolled_back") {
    return {
      title: "系统升级已回滚",
      statusLabel: "已自动回滚",
      badgeClass: "ui-badge-warn",
      accentColor: "var(--status-warn)",
      icon: "rollback",
    };
  }
  if (status === "failed" || status === "error" || status === "timeout") {
    return {
      title: "系统运维异常",
      statusLabel: "执行异常",
      badgeClass: "ui-badge-danger",
      accentColor: "var(--status-danger)",
      icon: "error",
    };
  }
  if (action === "restart") {
    return {
      title: "系统自重启完成",
      statusLabel: "已恢复在线",
      badgeClass: "ui-badge-ok",
      accentColor: "var(--status-ok)",
      icon: "restart",
    };
  }
  if (action === "upgrade" || action === "update") {
    return {
      title: "系统自升级完成",
      statusLabel: "升级成功",
      badgeClass: "ui-badge-ok",
      accentColor: "var(--status-ok)",
      icon: "ok",
    };
  }
  return {
    title: "系统运维回执",
    statusLabel: env.status || "已完成",
    badgeClass: status === "succeeded" || status === "ok" ? "ui-badge-ok" : "",
    accentColor: "var(--accent-primary)",
    icon: "ok",
  };
}

function SystemEventFooter({
  turnIndex,
  createdAt,
  copyKey,
  copiedKey,
  copyContent,
  onCopyText,
}: {
  turnIndex: number;
  createdAt: number;
  copyKey: string;
  copiedKey: string | null;
  copyContent: string;
  onCopyText: (key: string, text: string) => Promise<void>;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 8,
        fontSize: 11,
        color: "var(--text-faint)",
        paddingTop: 2,
      }}
    >
      <span>第 {turnIndex} 轮</span>
      {createdAt > 0 && <span className="mono">{formatClockTime(createdAt)}</span>}
      <button
        type="button"
        className="ui-btn ui-btn-ghost ui-btn-xs"
        style={{ height: 20, padding: "0 5px", fontSize: 11 }}
        onClick={() => void onCopyText(copyKey, copyContent)}
        title="复制内容"
      >
        {copiedKey === copyKey ? <Check size={11} /> : <Copy size={11} />}
      </button>
    </div>
  );
}

function LifecycleReportBody({
  env,
  eventId,
  theme,
  onOpenFile,
  linkContext,
}: {
  env: LifecycleReportEnvelope;
  eventId: string;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const meta = getLifecycleVisualMeta(env);
  const versionText =
    env.fromVersion && env.toVersion
      ? env.fromVersion === env.toVersion
        ? env.toVersion
        : `${env.fromVersion} → ${env.toVersion}`
      : env.toVersion || env.fromVersion || "";
  const rollbackLabel =
    env.rollbackStatus && env.rollbackStatus.toLowerCase() !== "none"
      ? env.rollbackStatus
      : "无回滚";

  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", fontSize: 12.5 }}>
        {meta.icon === "rollback" ? (
          <RotateCcw size={14} color={meta.accentColor} style={{ flexShrink: 0 }} />
        ) : meta.icon === "error" ? (
          <AlertTriangle size={14} color={meta.accentColor} style={{ flexShrink: 0 }} />
        ) : meta.icon === "restart" ? (
          <RefreshCw size={14} color={meta.accentColor} style={{ flexShrink: 0 }} />
        ) : (
          <ShieldCheck size={14} color={meta.accentColor} style={{ flexShrink: 0 }} />
        )}
        <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{meta.title}</span>
        <span className={`ui-badge ${meta.badgeClass}`}>{meta.statusLabel}</span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
        {env.profile && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            Profile: {env.profile}
          </span>
        )}
        {versionText && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            版本 {versionText}
          </span>
        )}
        {env.targetRef && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            Ref: {env.targetRef}
          </span>
        )}
        {env.onlineNodesCount !== undefined && env.totalNodesCount !== undefined && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            在线节点 {env.onlineNodesCount}/{env.totalNodesCount}
          </span>
        )}
        {env.rollbackStatus && (
          <span
            className={`ui-badge ${env.rollbackStatus.toLowerCase() !== "none" ? "ui-badge-warn" : ""}`}
            style={{ fontSize: 11 }}
          >
            回滚: {rollbackLabel.slice(0, 64)}
          </span>
        )}
      </div>

      {env.summaryMd && (
        <div style={{ fontSize: 13 }}>
          <MarkdownRenderer
            content={env.summaryMd}
            eventId={`sys_lc_${eventId}`}
            theme={theme}
            onFileClick={onOpenFile}
            linkContext={linkContext}
          />
        </div>
      )}

      <div>
        <button
          type="button"
          data-testid="system-event-raw-toggle"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ paddingLeft: 2, color: "var(--text-muted)" }}
          onClick={() => setDetailsOpen((v) => !v)}
        >
          {detailsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{detailsOpen ? "收起执行日志与原始回执" : "查看执行日志与原始回执"}</span>
        </button>
        {detailsOpen && (
          <div
            style={{
              marginTop: 6,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {env.nodesLines.length > 0 && (
              <div
                className="mono"
                style={{
                  padding: "7px 9px",
                  borderRadius: 7,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11,
                  color: "var(--text-secondary)",
                  whiteSpace: "pre-wrap",
                }}
              >
                {env.nodesLines.join("\n")}
              </div>
            )}
            {env.logExcerpt && (
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: "8px 10px",
                  borderRadius: 7,
                  background: "var(--bg-code)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11,
                  color: "var(--text-secondary)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  maxHeight: 220,
                  overflowY: "auto",
                }}
              >
                {env.logExcerpt}
              </pre>
            )}
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: "7px 9px",
                borderRadius: 7,
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-hairline)",
                fontSize: 10.5,
                color: "var(--text-muted)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: 160,
                overflowY: "auto",
              }}
            >
              {env.rawText}
            </pre>
          </div>
        )}
      </div>
    </>
  );
}

function ScheduledWakeupBody({
  env,
  eventId,
  theme,
  onOpenFile,
  linkContext,
}: {
  env: ScheduledWakeupEnvelope;
  eventId: string;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const [metaOpen, setMetaOpen] = useState(false);
  const visualLines = useMemo(() => {
    const lines = env.prompt.replace(/\r\n/g, "\n").split("\n");
    let count = 0;
    for (const l of lines) count += Math.max(1, Math.ceil(l.length / 72));
    return count;
  }, [env.prompt]);
  const isLongPrompt = visualLines > 4;
  const [promptExpanded, setPromptExpanded] = useState(!isLongPrompt);
  const scheduledLocal = formatIsoToLocalDisplay(env.scheduledAt);
  const firedLocal = formatIsoToLocalDisplay(env.firedAt);

  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", fontSize: 12.5 }}>
        <Bell size={14} color="#0284c7" style={{ flexShrink: 0 }} />
        <span className="ui-badge ui-badge-info">定时唤醒</span>
        <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{env.title}</span>
      </div>

      {(scheduledLocal || firedLocal) && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 11.5, color: "var(--text-muted)" }}>
          {scheduledLocal && (
            <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Clock size={11} />
              <span>计划时间 {scheduledLocal}</span>
            </span>
          )}
          {firedLocal && (
            <span className="mono">触发时间 {firedLocal}</span>
          )}
        </div>
      )}

      {env.prompt && (
        <div>
          <div
            style={
              isLongPrompt && !promptExpanded
                ? { position: "relative", maxHeight: 102, overflow: "hidden", fontSize: 13 }
                : { fontSize: 13 }
            }
          >
            <MarkdownRenderer
              content={env.prompt}
              eventId={`sys_wk_${eventId}`}
              theme={theme}
              onFileClick={onOpenFile}
              linkContext={linkContext}
            />
            {isLongPrompt && !promptExpanded && (
              <div
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 36,
                  background: "linear-gradient(to top, var(--bg-surface) 22%, transparent)",
                  pointerEvents: "none",
                }}
              />
            )}
          </div>
          {isLongPrompt && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ marginTop: 4, paddingLeft: 2 }}
              onClick={() => setPromptExpanded((v) => !v)}
            >
              {promptExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{promptExpanded ? "收起任务指令" : "展开完整任务指令"}</span>
            </button>
          )}
        </div>
      )}

      <div>
        <button
          type="button"
          data-testid="system-event-raw-toggle"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ paddingLeft: 2, color: "var(--text-muted)" }}
          onClick={() => setMetaOpen((v) => !v)}
        >
          {metaOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{metaOpen ? "收起元数据" : "查看原始元数据"}</span>
        </button>
        {metaOpen && (
          <pre
            className="mono"
            style={{
              margin: "5px 0 0",
              padding: "7px 9px",
              borderRadius: 7,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
              fontSize: 11,
              color: "var(--text-muted)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {[
              env.id ? `id: ${env.id}` : null,
              env.scheduledAt ? `scheduledAt: ${env.scheduledAt}` : null,
              env.firedAt ? `firedAt: ${env.firedAt}` : null,
            ]
              .filter(Boolean)
              .join("\n") || env.rawText}
          </pre>
        )}
      </div>
    </>
  );
}

function DecisionAnsweredBody({ env }: { env: DecisionAnsweredEnvelope }) {
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", fontSize: 12.5 }}>
        <CheckCircle2 size={14} color="var(--status-ok)" style={{ flexShrink: 0 }} />
        <span className="ui-badge ui-badge-ok">已完成决策</span>
        <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{env.title}</span>
        {env.answeredBy && (
          <span className="ui-badge" style={{ fontSize: 10.5 }}>
            决策人: {env.answeredBy}
          </span>
        )}
      </div>

      {env.question && (
        <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.55 }}>
          {env.question}
        </div>
      )}

      {env.selectedOptions.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {env.selectedOptions.map((opt, idx) => (
            <span
              key={`${opt.id ?? opt.label}_${idx}`}
              className="ui-badge ui-badge-accent"
              style={{ fontSize: 11.5, padding: "2px 9px" }}
            >
              <Check size={11} style={{ flexShrink: 0 }} />
              <span>{opt.label}</span>
            </span>
          ))}
        </div>
      )}

      {env.customAnswer && (
        <div
          style={{
            padding: "7px 10px",
            borderRadius: 8,
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            fontSize: 12.5,
            color: "var(--text-primary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {env.customAnswer}
        </div>
      )}
    </>
  );
}

function BrowserTakeoverBody({ env }: { env: BrowserTakeoverEnvelope }) {
  const [rawOpen, setRawOpen] = useState(false);
  const isCompleted = env.outcome === "completed";
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", fontSize: 12.5 }}>
        {isCompleted ? (
          <Globe size={14} color="var(--status-ok)" style={{ flexShrink: 0 }} />
        ) : (
          <Hand size={14} color="var(--status-warn)" style={{ flexShrink: 0 }} />
        )}
        <span className={`ui-badge ${isCompleted ? "ui-badge-ok" : "ui-badge-warn"}`}>
          {isCompleted ? "浏览器接管已完成" : "浏览器接管已取消"}
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
        {env.nodeId && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            Node: {env.nodeId}
          </span>
        )}
        {env.profileId && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            Profile: {env.profileId}
          </span>
        )}
        {env.leaseId && (
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            Lease: {env.leaseId}
            {env.reacquiredLease ? " (自动续租)" : ""}
          </span>
        )}
        {env.ssoStatus && (
          <span
            className={`ui-badge ${env.ssoStatus === "healthy" ? "ui-badge-ok" : "ui-badge-warn"}`}
            style={{ fontSize: 11 }}
          >
            SSO: {env.ssoStatus}
          </span>
        )}
      </div>

      {env.resolvedUrl && (
        <div
          className="mono"
          style={{
            fontSize: 12,
            color: "var(--text-secondary)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={env.resolvedUrl}
        >
          页面地址：{env.resolvedUrl}
        </div>
      )}

      {env.resolutionNote && (
        <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.5 }}>
          {env.resolutionNote}
        </div>
      )}

      <div>
        <button
          type="button"
          data-testid="system-event-raw-toggle"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ paddingLeft: 2, color: "var(--text-muted)" }}
          onClick={() => setRawOpen((v) => !v)}
        >
          {rawOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{rawOpen ? "收起原始指令" : "查看原始指令"}</span>
        </button>
        {rawOpen && (
          <pre
            className="mono"
            style={{
              margin: "5px 0 0",
              padding: "7px 9px",
              borderRadius: 7,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
              fontSize: 11,
              color: "var(--text-muted)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {env.rawText}
          </pre>
        )}
      </div>
    </>
  );
}

function ExternalDelegationEnvelopeBody({
  envelope,
  eventId,
  theme,
  onOpenFile,
  linkContext,
}: {
  envelope: Extract<ParsedSystemTurnEnvelope, { kind: "external_delegation_update" }>;
  eventId: string;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const [expandedInline, setExpandedInline] = useState(false);
  const externalDelegation = envelope.parsed;
  const primaryExt = externalDelegation.entries[0] ?? null;
  const effectiveStatus = primaryExt?.status;
  const statusDisplay = getChildReportStatusDisplay(effectiveStatus);
  const targetBotLabel = primaryExt?.targetBotName || "远端 Bot";
  const targetHubLabel = primaryExt?.targetHubLabel;
  const batchSummaryLabel =
    externalDelegation.mode === "batch"
      ? `批量外部委派${externalDelegation.batchKey ? `「${externalDelegation.batchKey}」` : ""} · ${externalDelegation.completedCount ?? 0}/${externalDelegation.totalCount ?? externalDelegation.entries.length} 完成`
      : primaryExt?.title || "跨 Hub 外部委派回报";
  const effectiveMarkdownBody =
    externalDelegation.mode === "single" ? primaryExt?.summary || "" : "";
  const { preview, truncated } = useMemo(
    () => truncateMarkdownSafely(effectiveMarkdownBody),
    [effectiveMarkdownBody],
  );
  const renderedMarkdown = expandedInline ? effectiveMarkdownBody : preview;

  return (
    <div data-testid="external-delegation-report-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 12.5, fontWeight: 600 }}>
        <Globe2 size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
        <span>
          {externalDelegation.mode === "batch"
            ? batchSummaryLabel
            : `跨 Hub 委派回报 · ${targetBotLabel}`}
        </span>
        {targetHubLabel && externalDelegation.mode !== "batch" && (
          <span className="ui-badge" style={{ fontSize: 10.5 }}>
            {targetHubLabel}
          </span>
        )}
        {statusDisplay && externalDelegation.mode !== "batch" && (
          <span className={`ui-badge ${statusDisplay.badgeClass}`}>{statusDisplay.label}</span>
        )}
        {externalDelegation.mode !== "batch" &&
          typeof primaryExt?.stepCount === "number" &&
          primaryExt.stepCount > 0 && (
            <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
              {primaryExt.stepCount} 步
            </span>
          )}
      </div>

      {externalDelegation.mode === "single" && primaryExt && (
        <>
          {(primaryExt.title || primaryExt.branchName || primaryExt.prUrl) && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 12 }}>
              {primaryExt.title && (
                <span style={{ fontWeight: 550, color: "var(--text-primary)" }}>{primaryExt.title}</span>
              )}
              {primaryExt.branchName && (
                <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                  <GitBranch size={10.5} />
                  <span>{primaryExt.branchName}</span>
                </span>
              )}
              {primaryExt.prUrl && /^https?:\/\//i.test(primaryExt.prUrl) && (
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => void openExternalUrl(primaryExt.prUrl!)}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                >
                  <ExternalLink size={11} />
                  <span>查看 PR</span>
                </button>
              )}
            </div>
          )}
          {effectiveMarkdownBody ? (
            <div style={{ fontSize: 13 }}>
              <MarkdownRenderer
                content={renderedMarkdown}
                eventId={`sys_ext_${eventId}`}
                theme={theme}
                onFileClick={onOpenFile}
                linkContext={linkContext}
              />
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
              外部委派状态已更新（{statusDisplay?.label ?? effectiveStatus ?? "已完成"}）。
            </div>
          )}
          {truncated && (
            <div>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setExpandedInline((v) => !v)}
              >
                {expandedInline ? "收起摘要" : "在此展开完整回报"}
              </button>
            </div>
          )}
        </>
      )}

      {externalDelegation.mode === "batch" && externalDelegation.entries.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {externalDelegation.entries.map((item, idx) => {
            const itemStatus = getChildReportStatusDisplay(item.status);
            return (
              <div
                key={`${item.externalDelegationId ?? idx}`}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 8,
                  padding: "8px 10px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 12 }}>
                  {itemStatus && (
                    <span className={`ui-badge ${itemStatus.badgeClass}`} style={{ fontSize: 10.5 }}>
                      {itemStatus.label}
                    </span>
                  )}
                  <span style={{ fontWeight: 600 }}>{item.targetBotName || "远端 Bot"}</span>
                  {item.targetHubLabel && (
                    <span style={{ color: "var(--text-muted)", fontSize: 11.5 }}>@{item.targetHubLabel}</span>
                  )}
                  {item.title && <span style={{ color: "var(--text-secondary)" }}>· {item.title}</span>}
                </div>
                {item.summary && (
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
                    {item.summary}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {externalDelegation.mode === "minimal" && (
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>跨 Hub 外部委派状态已更新。</div>
      )}
    </div>
  );
}

function GenericSystemBody({
  env,
  eventId,
  theme,
  onOpenFile,
  linkContext,
}: {
  env: GenericSystemEventEnvelope;
  eventId: string;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const isCron = env.kind === "cron_event";
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", fontSize: 12.5 }}>
        {isCron ? (
          <Clock size={14} color="#0284c7" style={{ flexShrink: 0 }} />
        ) : (
          <Terminal size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
        )}
        <span className={`ui-badge ${isCron ? "ui-badge-info" : ""}`}>
          {isCron ? "定时任务触发" : "系统事件"}
        </span>
        {env.attributes.title && (
          <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{env.attributes.title}</span>
        )}
      </div>
      {env.body && (
        <div style={{ fontSize: 13 }}>
          <MarkdownRenderer
            content={env.body}
            eventId={`sys_gen_${eventId}`}
            theme={theme}
            onFileClick={onOpenFile}
            linkContext={linkContext}
          />
        </div>
      )}
    </>
  );
}

export function SystemEventCard({
  envelope,
  turnIndex,
  createdAt,
  eventId,
  theme,
  copyKey,
  copiedKey,
  onCopyText,
  onOpenFile,
  linkContext,
}: SystemEventCardProps) {
  const borderLeftColor =
    envelope.kind === "lifecycle_report"
      ? getLifecycleVisualMeta(envelope).accentColor
      : envelope.kind === "scheduled_wakeup" || envelope.kind === "cron_event"
        ? "#0284c7"
        : envelope.kind === "decision_answered"
          ? "var(--status-ok)"
          : envelope.kind === "browser_takeover"
            ? envelope.outcome === "completed"
              ? "var(--status-ok)"
              : "var(--status-warn)"
            : "var(--accent-primary)";

  const copyPayload =
    envelope.kind === "scheduled_wakeup"
      ? envelope.prompt || envelope.rawText
      : envelope.kind === "decision_answered"
        ? [
            envelope.title,
            envelope.question,
            ...envelope.selectedOptions.map((o) => `- ${o.label}`),
            envelope.customAnswer,
          ]
            .filter(Boolean)
            .join("\n")
        : envelope.rawText;

  return (
    <div
      className="nous-system-event-card"
      data-testid="system-event-card"
      data-system-kind={envelope.kind}
      style={{ borderLeftColor }}
    >
      {envelope.kind === "lifecycle_report" && (
        <LifecycleReportBody
          env={envelope}
          eventId={eventId}
          theme={theme}
          onOpenFile={onOpenFile}
          linkContext={linkContext}
        />
      )}
      {envelope.kind === "scheduled_wakeup" && (
        <ScheduledWakeupBody
          env={envelope}
          eventId={eventId}
          theme={theme}
          onOpenFile={onOpenFile}
          linkContext={linkContext}
        />
      )}
      {envelope.kind === "decision_answered" && <DecisionAnsweredBody env={envelope} />}
      {envelope.kind === "browser_takeover" && <BrowserTakeoverBody env={envelope} />}
      {envelope.kind === "external_delegation_update" && (
        <ExternalDelegationEnvelopeBody
          envelope={envelope}
          eventId={eventId}
          theme={theme}
          onOpenFile={onOpenFile}
          linkContext={linkContext}
        />
      )}
      {(envelope.kind === "cron_event" || envelope.kind === "system_event") && (
        <GenericSystemBody
          env={envelope}
          eventId={eventId}
          theme={theme}
          onOpenFile={onOpenFile}
          linkContext={linkContext}
        />
      )}

      <SystemEventFooter
        turnIndex={turnIndex}
        createdAt={createdAt}
        copyKey={copyKey}
        copiedKey={copiedKey}
        copyContent={copyPayload}
        onCopyText={onCopyText}
      />
    </div>
  );
}
