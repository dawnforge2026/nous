import { useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  Gauge,
  KeyRound,
  Layers,
  Puzzle,
  RefreshCw,
} from "lucide-react";
import { formatCompactNumber, type FailoverErrorClass } from "../../lib/api.js";
import type { TurnAcpExtensionItem, TurnFailoverItem } from "../../lib/chat-stream.js";

const ERROR_CLASS_LABELS: Record<FailoverErrorClass, string> = {
  rate_limit: "限流 (429)",
  quota_exhausted: "配额耗尽",
  auth_expired: "认证失效 (401)",
  service_unavailable: "服务不可用 (5xx)",
  provider_timeout: "请求超时",
  process_crash: "进程异常退出",
  user_abort: "用户中止",
  permission_denied: "权限拒绝",
  policy_blocked: "策略拦截",
  invalid_request: "无效请求",
  unknown: "未知异常",
};

export function formatFailoverErrorClassLabel(errorClass: FailoverErrorClass): string {
  return ERROR_CLASS_LABELS[errorClass] ?? errorClass;
}

export interface FormattedFailoverBannerMeta {
  mode: TurnFailoverItem["mode"];
  title: string;
  routeLabel: string;
  modeBadge: string;
  safetyNote: string;
  tone: "info" | "warn";
}

/**
 * Pure presenter helper formatting a `provider_failover` event so UI cleanly distinguishes
 * `same_turn_retry` (0 mutating tool calls -> safe automatic retry) from `next_turn_handoff`
 * (>0 mutating tool calls -> switched for next turn without duplicating side effects).
 */
export function formatFailoverBannerMeta(item: TurnFailoverItem): FormattedFailoverBannerMeta {
  const errorLabel = formatFailoverErrorClassLabel(item.errorClass);
  const routeLabel = `${item.fromProvider}/${item.fromModel} → ${item.toProvider}/${item.toModel}`;
  if (item.mode === "same_turn_retry") {
    return {
      mode: "same_turn_retry",
      title: `自动容灾重试 (${item.attempt}/${Math.max(item.attempt, item.maxAttempts)}) · ${errorLabel}`,
      routeLabel,
      modeBadge: "同轮安全重试",
      safetyNote: "本轮变更类工具调用 = 0，已自动切至备用 Provider 安全重试。",
      tone: "info",
    };
  }
  return {
    mode: "next_turn_handoff",
    title: `容灾切换（下轮接续，未重放）· ${errorLabel}`,
    routeLabel,
    modeBadge: "下轮接续 (Zero-Mutation Gate)",
    safetyNote: `本轮已执行 ${item.mutatingToolCalls} 次写/变更操作，为防重复副作用未自动重放，下一轮将由备用 Provider 继续。`,
    tone: "warn",
  };
}

export interface FormattedAcpExtensionChipMeta {
  categoryLabel: "Compaction" | "Quota" | "Auth" | "Extension";
  summaryText: string;
  tone: "neutral" | "info" | "ok" | "warn" | "danger";
  detailText: string;
}

/**
 * Pure presenter helper formatting an `acp_extension` event into a compact chip label & tone
 * (`Compaction`, `Quota`, `Auth`, `Extension`).
 */
export function formatAcpExtensionChipMeta(item: TurnAcpExtensionItem): FormattedAcpExtensionChipMeta {
  if (item.kind === "compaction_update") {
    const tokenPart =
      item.tokensBefore !== undefined && item.tokensAfter !== undefined
        ? `${formatCompactNumber(item.tokensBefore)} → ${formatCompactNumber(item.tokensAfter)}`
        : item.status ?? "updated";
    const tone =
      item.status === "failed" || item.status === "error"
        ? "danger"
        : item.status === "completed" || item.status === "done"
          ? "ok"
          : "info";
    return {
      categoryLabel: "Compaction",
      summaryText: tokenPart,
      tone,
      detailText: item.summary || `Context compaction (${item.status ?? "updated"})`,
    };
  }

  if (item.kind === "quota_status") {
    const exhausted = Boolean(item.quotaExhausted || item.status === "exhausted");
    const quotaText = exhausted
      ? "已耗尽"
      : item.quotaRemaining !== undefined && item.quotaLimit !== undefined
        ? `${formatCompactNumber(item.quotaRemaining)}/${formatCompactNumber(item.quotaLimit)}`
        : item.quotaRemaining !== undefined
          ? `剩余 ${formatCompactNumber(item.quotaRemaining)}`
          : item.status ?? "updated";
    const resetSuffix = item.quotaResetAt ? ` · 重置 ${String(item.quotaResetAt)}` : "";
    return {
      categoryLabel: "Quota",
      summaryText: quotaText,
      tone: exhausted ? "danger" : "info",
      detailText: `${item.summary || quotaText}${resetSuffix}`,
    };
  }

  if (item.kind === "auth_status") {
    const state = item.authState ?? "unknown";
    const tone =
      state === "valid"
        ? "ok"
        : state === "expiring"
          ? "warn"
          : state === "expired" || state === "reauth_required"
            ? "danger"
            : "neutral";
    return {
      categoryLabel: "Auth",
      summaryText: state,
      tone,
      detailText: item.summary || `Auth status: ${state}`,
    };
  }

  return {
    categoryLabel: "Extension",
    summaryText: item.method.replace(/^_ext\//, ""),
    tone: "neutral",
    detailText: item.summary || item.method,
  };
}

function toneBadgeClass(tone: FormattedAcpExtensionChipMeta["tone"]): string {
  switch (tone) {
    case "ok":
      return "ui-badge-ok";
    case "warn":
      return "ui-badge-warn";
    case "danger":
      return "ui-badge-danger";
    case "info":
      return "ui-badge-accent";
    default:
      return "";
  }
}

export function ProviderFailoverBanner({ items }: { items: TurnFailoverItem[] }) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  if (!items || items.length === 0) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }} data-testid="provider-failover-banners">
      {items.map((item) => {
        const meta = formatFailoverBannerMeta(item);
        const open = Boolean(expandedIds[item.eventId]);
        const isWarn = meta.tone === "warn";
        return (
          <div
            key={item.eventId}
            data-testid={`failover-banner-${item.mode}`}
            style={{
              border: `1px solid ${isWarn ? "var(--status-warn)" : "var(--border-hairline)"}`,
              borderRadius: 10,
              background: isWarn ? "var(--status-warn-bg)" : "var(--accent-soft)",
              overflow: "hidden",
            }}
          >
            <button
              type="button"
              onClick={() =>
                setExpandedIds((prev) => ({ ...prev, [item.eventId]: !prev[item.eventId] }))
              }
              style={{
                width: "100%",
                border: "none",
                background: "transparent",
                padding: "7px 11px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                cursor: "pointer",
                textAlign: "left",
                color: isWarn ? "var(--status-warn)" : "var(--text-primary)",
                fontSize: 12,
              }}
            >
              <span style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1, flexWrap: "wrap" }}>
                {isWarn ? (
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <RefreshCw size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                )}
                <span style={{ fontWeight: 600 }}>{meta.title}</span>
                <span className={`ui-badge ${isWarn ? "ui-badge-warn" : "ui-badge-accent"}`}>
                  {meta.modeBadge}
                </span>
                <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  <ArrowRightLeft size={10} style={{ display: "inline", verticalAlign: "-1px", marginRight: 4 }} />
                  {meta.routeLabel}
                </span>
              </span>
              {open ? <ChevronDown size={13} style={{ flexShrink: 0 }} /> : <ChevronRight size={13} style={{ flexShrink: 0 }} />}
            </button>
            {open && (
              <div
                style={{
                  borderTop: "1px solid var(--border-hairline)",
                  padding: "8px 12px",
                  background: "var(--bg-surface)",
                  fontSize: 12,
                  color: "var(--text-secondary)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div>{meta.safetyNote}</div>
                {item.reason && (
                  <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-word" }}>
                    原因：{item.reason}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function AcpExtensionChipList({ items }: { items: TurnAcpExtensionItem[] }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (!items || items.length === 0) return null;

  const selected = selectedId ? items.find((i) => i.eventId === selectedId) ?? null : null;

  const renderIcon = (kind: TurnAcpExtensionItem["kind"]) => {
    switch (kind) {
      case "compaction_update":
        return <Layers size={11} style={{ flexShrink: 0 }} />;
      case "quota_status":
        return <Gauge size={11} style={{ flexShrink: 0 }} />;
      case "auth_status":
        return <KeyRound size={11} style={{ flexShrink: 0 }} />;
      default:
        return <Puzzle size={11} style={{ flexShrink: 0 }} />;
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }} data-testid="acp-extension-chips">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {items.map((item) => {
          const meta = formatAcpExtensionChipMeta(item);
          const isOpen = selectedId === item.eventId;
          return (
            <button
              key={item.eventId}
              type="button"
              data-testid={`acp-ext-chip-${item.kind}`}
              className={`ui-badge ${toneBadgeClass(meta.tone)}`}
              title={meta.detailText}
              onClick={() => setSelectedId((cur) => (cur === item.eventId ? null : item.eventId))}
              style={{
                cursor: "pointer",
                border: isOpen ? "1px solid var(--accent-primary)" : undefined,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                padding: "3px 8px",
              }}
            >
              {renderIcon(item.kind)}
              <span style={{ fontWeight: 600 }}>{meta.categoryLabel}</span>
              <span className="mono">{meta.summaryText}</span>
              {item.truncated && <span style={{ opacity: 0.75 }}>(截断)</span>}
            </button>
          );
        })}
      </div>

      {selected && (
        <div
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 8,
            padding: "8px 10px",
            background: "var(--bg-subtle)",
            fontSize: 11.5,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
              {selected.method}
            </span>
            {selected.provider && (
              <span className="ui-badge mono" style={{ fontSize: 10 }}>
                {selected.provider}
              </span>
            )}
          </div>
          {selected.summary && (
            <div style={{ color: "var(--text-secondary)" }}>{selected.summary}</div>
          )}
          {selected.data !== undefined && (
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: 7,
                borderRadius: 6,
                background: "var(--bg-code)",
                fontSize: 11,
                maxHeight: 160,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {JSON.stringify(selected.data, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
