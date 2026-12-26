import { useState } from "react";
import { Zap } from "lucide-react";
import type { TokenQuadrant } from "../../lib/api.js";
import { computeCacheHitPercent } from "../../lib/chat-stream.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { formatShortHM, shortSessionTag } from "./helpers.js";

export function RolloverChapterDivider({
  fromSessionId,
  toSessionId,
  toGenerationIndex,
  timestamp,
  isJustNow = false,
  rolloverReason,
  continuityBrief,
  priorMetrics,
  theme,
  onOpenFile,
}: {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  timestamp?: number | null;
  isJustNow?: boolean;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  priorMetrics?: {
    turnCount?: number;
    stepCount?: number;
    tokens?: TokenQuadrant;
  } | null;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const clockLabel = formatShortHM(timestamp);
  const fromShort = shortSessionTag(fromSessionId);
  const toShort = shortSessionTag(toSessionId);
  const cacheHitPct = priorMetrics?.tokens
    ? computeCacheHitPercent(priorMetrics.tokens.grossInput, priorMetrics.tokens.cachedInput)
    : 0;

  return (
    <div style={{ width: "100%" }} data-testid="rollover-chapter-divider">
      <div className="nous-rollover-divider">
        <button
          type="button"
          className="nous-rollover-divider-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={`滚新交接 (${fromSessionId} → ${toSessionId}) · 点击展开/收起交接简报`}
        >
          <Zap size={12} style={{ color: "var(--status-warn)", flexShrink: 0 }} />
          <span>
            {isJustNow
              ? `刚刚 · 已自动滚新开启 Gen#${toGenerationIndex}`
              : `${clockLabel ? `${clockLabel} ` : ""}已滚新至 Gen#${toGenerationIndex}`}
          </span>
          <span className="mono" style={{ opacity: 0.78 }}>
            ({fromShort} → {toShort})
          </span>
          <span style={{ color: "var(--accent-primary)", fontWeight: 600 }}>
            · {open ? "收起交接简报 ▲" : "查看交接简报 ▼"}
          </span>
        </button>
      </div>

      {open && (
        <div className="nous-rollover-brief-card" data-testid="rollover-brief-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontWeight: 600,
                fontSize: 12,
                color: "var(--text-primary)",
              }}
            >
              <Zap size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              <span>滚新交接简报 (Continuity Brief)</span>
            </span>
            {rolloverReason && (
              <span className="ui-badge ui-badge-warn" title={rolloverReason}>
                {rolloverReason}
              </span>
            )}
          </div>

          {priorMetrics && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              <span className="ui-badge">前代结算</span>
              {typeof priorMetrics.stepCount === "number" && priorMetrics.stepCount > 0 && (
                <span className="mono">{priorMetrics.stepCount} 步</span>
              )}
              {typeof priorMetrics.turnCount === "number" && (
                <span className="mono">{priorMetrics.turnCount} 轮</span>
              )}
              {priorMetrics.tokens && (
                <>
                  <span className="mono">毛输入 {formatTokenCompact(priorMetrics.tokens.grossInput)}</span>
                  <span className="mono">净新增 {formatTokenCompact(priorMetrics.tokens.uncachedInput)}</span>
                  <span className="mono">缓存命中 {cacheHitPct}%</span>
                </>
              )}
            </div>
          )}

          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 8, fontSize: 12.5 }}>
            {continuityBrief && continuityBrief.trim() ? (
              <MarkdownRenderer
                content={continuityBrief}
                eventId={`rollover_brief_${fromSessionId}_${toSessionId}`}
                theme={theme}
                onFileClick={onOpenFile}
              />
            ) : (
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                该次滚新未记录结构化交接简报正文。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
