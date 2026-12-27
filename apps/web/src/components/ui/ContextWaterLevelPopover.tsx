import type { ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, History } from "lucide-react";
import type { SessionSummary } from "../../lib/api.js";
import { formatRelativeTime, getSessionStatusMeta } from "../../lib/chat-stream.js";
import { formatTokenCompact, type ContextWaterLevel } from "../../lib/rollover-chains.js";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ContextWaterLevelPopoverProps {
  contextWaterLevel: ContextWaterLevel;
  labelText: string;
  unknownTooltip: string;
  waterLevelBar?: ReactNode;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  segments: SessionSummary[];
  activeStreamSessionId: string;
  effectiveRolloverCount: number;
  rolloverBadgeLabel: string | null;
  onOpenSession?: (sessionId: string) => void;
}

export function ContextWaterLevelPopover({
  contextWaterLevel,
  labelText,
  unknownTooltip,
  waterLevelBar,
  totalInputTokens,
  totalCachedTokens,
  totalOutputTokens,
  segments,
  activeStreamSessionId,
  effectiveRolloverCount,
  rolloverBadgeLabel,
  onOpenSession,
}: ContextWaterLevelPopoverProps) {
  const ringPct = contextWaterLevel.unknown
    ? 0
    : Math.max(contextWaterLevel.peak > 0 ? 4 : 0, Math.min(100, contextWaterLevel.pct));
  const ringStrokeDashoffset = RING_CIRCUMFERENCE * (1 - ringPct / 100);
  const ringStrokeColor = contextWaterLevel.unknown
    ? "var(--text-faint)"
    : contextWaterLevel.level === "critical"
      ? "var(--status-danger)"
      : contextWaterLevel.level === "warn"
        ? "var(--status-warn)"
        : "var(--status-ok)";

  const grossInputTokens = Math.max(0, totalInputTokens);
  const cachedTokens = Math.max(0, totalCachedTokens);
  const outputTokens = Math.max(0, totalOutputTokens);
  const totalInputForHitRate = Math.max(grossInputTokens, cachedTokens);
  const cacheHitPct =
    totalInputForHitRate > 0
      ? Math.min(100, Math.round((cachedTokens / totalInputForHitRate) * 100))
      : 0;

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="context-water-level"
          data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
          className="nous-water-ring-trigger"
          aria-label="上下文窗口水位与滚新分段"
          title={
            contextWaterLevel.unknown
              ? `${unknownTooltip}（窗口上限 ${contextWaterLevel.window.toLocaleString()} tokens）`
              : `上下文水位：${contextWaterLevel.peak.toLocaleString()} / ${contextWaterLevel.window.toLocaleString()} tokens (${contextWaterLevel.pct}%) · 点击查看详情`
          }
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            aria-hidden="true"
            style={{ flexShrink: 0, transform: "rotate(-90deg)" }}
          >
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              stroke="var(--border-strong)"
              strokeWidth="2"
            />
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              stroke={ringStrokeColor}
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={ringStrokeDashoffset}
              style={{ transition: "stroke-dashoffset 220ms ease, stroke 180ms ease" }}
            />
          </svg>
          <span
            className="mono"
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: contextWaterLevel.unknown
                ? "var(--text-muted)"
                : contextWaterLevel.level === "critical"
                  ? "var(--status-danger)"
                  : contextWaterLevel.level === "warn"
                    ? "var(--status-warn)"
                    : "var(--text-secondary)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {labelText}
          </span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="nous-popover"
          side="bottom"
          align="end"
          sideOffset={6}
          style={{ width: 288, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
        >
          {/* Water-Level Occupancy Summary */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                上下文窗口占用
              </span>
              <span className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: ringStrokeColor }}>
                {labelText}
              </span>
            </div>
            {waterLevelBar ?? (
              <div
                className="nous-water-level-bar"
                style={{ width: "100%", height: 5 }}
                role="progressbar"
                aria-label="上下文窗口水位"
                aria-valuenow={contextWaterLevel.unknown ? undefined : contextWaterLevel.pct}
                aria-valuetext={contextWaterLevel.unknown ? unknownTooltip : `${contextWaterLevel.pct}%`}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`nous-water-level-fill ${contextWaterLevel.level}`}
                  data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
                  style={{ width: `${ringPct}%` }}
                />
              </div>
            )}
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {contextWaterLevel.unknown
                ? `${unknownTooltip}（窗口 ${formatTokenCompact(contextWaterLevel.window)}）`
                : `峰值 ${contextWaterLevel.peak.toLocaleString()} / ${contextWaterLevel.window.toLocaleString()} tokens`}
            </div>
          </div>

          {/* Token Breakdown & Cache Hit Rate */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
              gap: 6,
              padding: "8px 0",
              borderTop: "1px solid var(--border-hairline)",
              borderBottom: segments.length > 1 ? "1px solid var(--border-hairline)" : undefined,
            }}
          >
            <div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>总输入</div>
              <div className="mono" style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                {formatTokenCompact(grossInputTokens)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>缓存命中</div>
              <div className="mono" style={{ fontSize: 12, fontWeight: 600, color: "var(--status-ok)" }}>
                {cacheHitPct}%
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>总输出</div>
              <div className="mono" style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
                {formatTokenCompact(outputTokens)}
              </div>
            </div>
          </div>

          {/* Rollover History Segments Switcher */}
          {segments.length > 1 && onOpenSession && (
            <div
              data-testid="rollover-segments-trigger"
              style={{ display: "flex", flexDirection: "column", gap: 4 }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <History size={11} />
                  <span>历史滚新分段 ({segments.length})</span>
                </span>
                {rolloverBadgeLabel && (
                  <span
                    className="ui-badge mono"
                    title={`该逻辑对话已自动上下文滚新 ${effectiveRolloverCount} 次`}
                  >
                    {rolloverBadgeLabel}
                  </span>
                )}
              </div>
              <div style={{ maxHeight: 170, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                {segments.map((seg, idx) => {
                  const isLatest = idx === segments.length - 1;
                  const isCurrent = seg.id === activeStreamSessionId;
                  const meta = getSessionStatusMeta(seg.status);
                  return (
                    <button
                      key={seg.id}
                      type="button"
                      className="radix-menu-item"
                      style={{
                        border: "none",
                        background: isCurrent ? "var(--bg-active)" : "transparent",
                        width: "100%",
                        textAlign: "left",
                      }}
                      onClick={() => {
                        if (!isCurrent) onOpenSession(seg.id);
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span className={`status-dot ${meta.dotClass}`} style={{ width: 6, height: 6, flexShrink: 0 }} />
                        <span style={{ fontWeight: isCurrent ? 600 : 450, fontSize: 12 }}>
                          第 {idx + 1} 段{isLatest ? " · 最新" : ""}
                        </span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {seg.turnCount} 轮 · {formatRelativeTime(seg.updatedAt)}
                        </span>
                      </span>
                      {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
