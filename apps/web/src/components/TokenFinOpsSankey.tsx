import { useMemo, useState } from "react";
import type { TaskTraceResponse, TokenQuadrant } from "../lib/api.js";
import {
  formatTokenCompact,
  getTokenMetricValue,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../lib/rollover-chains.js";

/**
 * Deterministic, high-contrast Bot accent palette shared between
 * `TaskCollaborationGraph` and `TokenFinOpsSankey`.
 */
export const BOT_VIZ_PALETTE = [
  "#3b82f6", // Blue
  "#10b981", // Emerald
  "#f59e0b", // Amber
  "#8b5cf6", // Violet
  "#06b6d4", // Cyan
  "#ec4899", // Rose
  "#f97316", // Orange
  "#14b8a6", // Teal
] as const;

export function getBotVizColor(index: number): string {
  const safe = Number.isFinite(index) && index >= 0 ? Math.trunc(index) : 0;
  return BOT_VIZ_PALETTE[safe % BOT_VIZ_PALETTE.length]!;
}

export type SankeyBucketKey = "cached" | "uncached" | "output";

interface BucketMeta {
  key: SankeyBucketKey;
  label: string;
  shortLabel: string;
  color: string;
}

const BUCKET_META: Record<SankeyBucketKey, BucketMeta> = {
  cached: {
    key: "cached",
    label: "缓存读取 (Cached)",
    shortLabel: "缓存读取",
    color: "#06b6d4",
  },
  uncached: {
    key: "uncached",
    label: "净新增输入 (Uncached)",
    shortLabel: "净新增输入",
    color: "#3b82f6",
  },
  output: {
    key: "output",
    label: "模型输出 (Output)",
    shortLabel: "模型输出",
    color: "#8b5cf6",
  },
};

const BUCKET_ORDER: readonly SankeyBucketKey[] = ["cached", "uncached", "output"];

/**
 * Minimum center-to-center vertical distance between right-column 2-line bucket labels
 * (~26px text block height + >=20px clear whitespace >= 18px minimum spacing).
 */
export const SANKEY_BUCKET_LABEL_MIN_STEP = 46;

/** Minimum vertical gap (px) between adjacent Layer 2 cost-bucket bars. */
export const SANKEY_BUCKET_MIN_GAP = 18;

export interface TokenSankeyNode {
  id: string;
  layer: 0 | 1 | 2;
  kind: "root" | "bot" | "bucket";
  botId?: string;
  bucketKey?: SankeyBucketKey;
  label: string;
  shortLabel: string;
  color: string;
  value: number;
  share: number;
  cacheHitRatio?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** De-collided vertical anchor (`y`) for this node's 2-line SVG label. */
  labelY: number;
}

export interface TokenSankeyLink {
  id: string;
  layer: 0 | 1;
  sourceId: string;
  targetId: string;
  botId: string;
  bucketKey?: SankeyBucketKey;
  color: string;
  value: number;
  shareOfTotal: number;
  shareOfBot: number;
  path: string;
  sourceY: number;
  targetY: number;
}

export interface TokenSankeyBotShare {
  botId: string;
  name: string;
  color: string;
  /** Flow total used in 3-layer Sankey (sum of scaled cost buckets, including model output). */
  value: number;
  /** Explicit flow total for this Bot under `metric` (identical to `value`, includes model output). */
  flowValue: number;
  /** Metric value returned by `getTokenMetricValue(bot.tokens, metric)`. */
  metricValue: number;
  /** Share (`0..1`) of total Sankey flow (`totalFlow > 0 ? flowValue / totalFlow : 0`). */
  flowShare: number;
  /** Unified share (`0..1`), equal to `flowShare`, so SVG nodes and legend chips are 100% identical. */
  share: number;
  cacheHitRatio: number;
}

export interface TokenSankeyLayout {
  metric: TokenMetricMode;
  width: number;
  height: number;
  totalValue: number;
  nodes: TokenSankeyNode[];
  links: TokenSankeyLink[];
  botShares: TokenSankeyBotShare[];
}

export interface TokenFinOpsSankeyProps {
  trace: TaskTraceResponse;
  metric: TokenMetricMode;
  mode: "compact" | "expanded";
  selectedBotId?: string | null;
  onSelectBot: (botId: string) => void;
}

function computeBotBucketFlows(
  tokens: TokenQuadrant,
  metric: TokenMetricMode,
): Record<SankeyBucketKey, number> {
  const cachedIn = Math.max(0, Math.round(Number.isFinite(tokens.cachedInput) ? tokens.cachedInput : 0));
  const uncachedIn = Math.max(0, Math.round(Number.isFinite(tokens.uncachedInput) ? tokens.uncachedInput : 0));
  const out = Math.max(0, Math.round(Number.isFinite(tokens.output) ? tokens.output : 0));

  if (metric === "gross") {
    return {
      cached: cachedIn,
      uncached: uncachedIn,
      output: out,
    };
  }
  if (metric === "uncached") {
    return {
      cached: 0,
      uncached: uncachedIn,
      output: out,
    };
  }
  // weighted: cached * 0.1 + uncached * 1.0 + output * 4.0
  return {
    cached: Math.round(cachedIn * 0.1),
    uncached: Math.round(uncachedIn * 1.0),
    output: Math.round(out * 4.0),
  };
}

/**
 * Computes the unified Sankey flow value (including model output) for a single `TokenQuadrant`.
 */
export function computeTokenFlowValue(tokens: TokenQuadrant, metric: TokenMetricMode): number {
  const buckets = computeBotBucketFlows(tokens, metric);
  return buckets.cached + buckets.uncached + buckets.output;
}

/**
 * Computes the unified Sankey root total (including model output) for a `TaskTraceResponse`,
 * matching `computeTokenSankeyLayout(trace, metric).totalValue` bit-for-bit.
 */
export function computeTokenSankeyFlowTotal(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
): number {
  if (trace.bots.length === 0) {
    return computeTokenFlowValue(trace.summary.tokens, metric);
  }
  return trace.bots.reduce((sum, bot) => sum + computeTokenFlowValue(bot.tokens, metric), 0);
}

function stackColumnHeights(
  values: readonly number[],
  totalValue: number,
  usableHeight: number,
  padTop: number,
  opts?: { minGap?: number; minBarHeight?: number },
): Array<{ y: number; height: number }> {
  const count = values.length;
  if (count === 0 || totalValue <= 0) return [];
  const defaultGap = count > 1 ? Math.min(14, Math.floor((usableHeight * 0.24) / (count - 1))) : 0;
  const maxFeasibleGap =
    count > 1 ? Math.max(0, Math.floor((usableHeight - count * 8) / (count - 1))) : 0;
  const gap =
    count > 1
      ? Math.min(maxFeasibleGap, Math.max(defaultGap, opts?.minGap ?? 0))
      : 0;
  const availH = Math.max(count * 4, usableHeight - gap * Math.max(0, count - 1));
  const preferredMinH = opts?.minBarHeight ?? 12;
  const minH =
    availH >= count * preferredMinH ? preferredMinH : Math.max(4, Math.floor(availH / count));

  const locked = new Array<boolean>(count).fill(false);
  const heights = new Array<number>(count).fill(0);

  let remainingAvail = availH;
  let remainingVal = totalValue;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < count; i++) {
      if (locked[i]) continue;
      const raw = remainingVal > 0 ? (values[i]! / remainingVal) * remainingAvail : 0;
      if (raw < minH) {
        locked[i] = true;
        heights[i] = minH;
        remainingAvail = Math.max(0, remainingAvail - minH);
        remainingVal = Math.max(0, remainingVal - values[i]!);
        changed = true;
      }
    }
  }

  for (let i = 0; i < count; i++) {
    if (!locked[i]) {
      heights[i] = remainingVal > 0 ? (values[i]! / remainingVal) * remainingAvail : minH;
    }
  }

  const placed: Array<{ y: number; height: number }> = [];
  let cursor = padTop;
  for (let i = 0; i < count; i++) {
    const h = Math.max(1, heights[i]!);
    placed.push({ y: cursor, height: h });
    cursor += h + gap;
  }
  return placed;
}

function computeNonOverlappingLabelYs(
  placements: ReadonlyArray<{ y: number; height: number }>,
  minCenterStep: number,
  minY: number,
  maxY: number,
): number[] {
  const n = placements.length;
  if (n === 0) return [];
  const centers = placements.map((p) => p.y + p.height / 2);
  if (n === 1) {
    return [Math.max(minY, Math.min(maxY, centers[0]!))];
  }
  const effectiveStep = Math.min(minCenterStep, Math.max(1, (maxY - minY) / (n - 1)));
  const ys = [...centers];

  ys[0] = Math.max(minY, Math.min(maxY, ys[0]!));
  for (let i = 1; i < n; i++) {
    ys[i] = Math.max(ys[i]!, ys[i - 1]! + effectiveStep);
  }
  if (ys[n - 1]! > maxY) {
    ys[n - 1] = maxY;
    for (let i = n - 2; i >= 0; i--) {
      ys[i] = Math.min(ys[i]!, ys[i + 1]! - effectiveStep);
    }
  }
  if (ys[0]! < minY) {
    ys[0] = minY;
    for (let i = 1; i < n; i++) {
      ys[i] = Math.max(ys[i]!, ys[i - 1]! + effectiveStep);
    }
  }
  return ys;
}

function buildSankeyRibbonPath(
  x0: number,
  y0Top: number,
  y0Bot: number,
  x1: number,
  y1Top: number,
  y1Bot: number,
): string {
  const cx = Number(((x0 + x1) / 2).toFixed(2));
  return [
    `M ${x0.toFixed(2)} ${y0Top.toFixed(2)}`,
    `C ${cx} ${y0Top.toFixed(2)}, ${cx} ${y1Top.toFixed(2)}, ${x1.toFixed(2)} ${y1Top.toFixed(2)}`,
    `L ${x1.toFixed(2)} ${y1Bot.toFixed(2)}`,
    `C ${cx} ${y1Bot.toFixed(2)}, ${cx} ${y0Bot.toFixed(2)}, ${x0.toFixed(2)} ${y0Bot.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function truncateSvgLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Pure deterministic layout engine for the 3-layer Token FinOps Sankey diagram:
 * - Layer 0 (Left): `任务总量` (includes model output)
 * - Layer 1 (Middle): Participating Bots (colored deterministically via `BOT_VIZ_PALETTE`)
 * - Layer 2 (Right): Cost structure buckets (`cached`, `uncached`, `output`) scaled to `metric`:
 *   - `gross`: `cached + uncached + output`
 *   - `uncached`: `uncached + output` (omits `cached`)
 *   - `weighted`: `cached*0.1 + uncached*1.0 + output*4.0`
 * Strictly preserves exact flow conservation across all 3 layers and unifies `flowValue`/`flowShare`
 * between SVG nodes, root totals, and legend chips.
 */
export function computeTokenSankeyLayout(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
  opts?: { width?: number; height?: number },
): TokenSankeyLayout {
  const width = Math.max(360, opts?.width ?? 560);
  const height = Math.max(210, opts?.height ?? Math.max(256, 114 + trace.bots.length * 46));
  const padTop = 30;
  const padBottom = 20;
  const padLeft = 102;
  const padRight = 136;
  const nodeWidth = 14;
  const usableH = Math.max(80, height - padTop - padBottom);

  const botEntries = trace.bots.map((bot, index) => {
    const color = getBotVizColor(index);
    const buckets = computeBotBucketFlows(bot.tokens, metric);
    const flowValue = buckets.cached + buckets.uncached + buckets.output;
    const metricValue = getTokenMetricValue(bot.tokens, metric);
    const cacheHitRatio =
      bot.tokens.grossInput > 0
        ? Math.min(1, Math.max(0, bot.tokens.cachedInput / bot.tokens.grossInput))
        : 0;
    return {
      bot,
      color,
      buckets,
      flowValue,
      metricValue,
      cacheHitRatio,
    };
  });

  const totalValue = botEntries.reduce((sum, entry) => sum + entry.flowValue, 0);

  const botShares: TokenSankeyBotShare[] = botEntries.map((entry) => {
    const flowShare = totalValue > 0 ? entry.flowValue / totalValue : 0;
    return {
      botId: entry.bot.botId,
      name: entry.bot.name,
      color: entry.color,
      value: entry.flowValue,
      flowValue: entry.flowValue,
      metricValue: entry.metricValue,
      flowShare,
      share: flowShare,
      cacheHitRatio: entry.cacheHitRatio,
    };
  });

  if (totalValue <= 0) {
    return {
      metric,
      width,
      height,
      totalValue: 0,
      nodes: [],
      links: [],
      botShares,
    };
  }

  const x0 = padLeft;
  const x1 = padLeft + Math.round((width - padLeft - padRight - nodeWidth) * 0.48);
  const x2 = width - padRight - nodeWidth;

  const nodes: TokenSankeyNode[] = [];
  const links: TokenSankeyLink[] = [];

  // Layer 0: single Root node
  const rootCacheHitRatio =
    trace.summary.tokens.grossInput > 0
      ? Math.min(1, Math.max(0, trace.summary.tokens.cachedInput / trace.summary.tokens.grossInput))
      : 0;
  const rootNode: TokenSankeyNode = {
    id: "root:total",
    layer: 0,
    kind: "root",
    label: "任务总量",
    shortLabel: "任务总量",
    color: "#64748b",
    value: totalValue,
    share: 1,
    cacheHitRatio: rootCacheHitRatio,
    x: x0,
    y: padTop,
    width: nodeWidth,
    height: usableH,
    labelY: padTop + usableH / 2,
  };
  nodes.push(rootNode);

  // Layer 1: positive-flow Bot nodes
  const activeBots = botEntries.filter((entry) => entry.flowValue > 0);
  const botPlacements = stackColumnHeights(
    activeBots.map((entry) => entry.flowValue),
    totalValue,
    usableH,
    padTop,
  );
  const botLabelYs = computeNonOverlappingLabelYs(botPlacements, 32, padTop + 12, height - 18);
  const botNodeById = new Map<string, TokenSankeyNode>();
  for (let i = 0; i < activeBots.length; i++) {
    const entry = activeBots[i]!;
    const place = botPlacements[i]!;
    const node: TokenSankeyNode = {
      id: `bot:${entry.bot.botId}`,
      layer: 1,
      kind: "bot",
      botId: entry.bot.botId,
      label: entry.bot.name,
      shortLabel: truncateSvgLabel(entry.bot.name, 12),
      color: entry.color,
      value: entry.flowValue,
      share: entry.flowValue / totalValue,
      cacheHitRatio: entry.cacheHitRatio,
      x: x1,
      y: place.y,
      width: nodeWidth,
      height: place.height,
      labelY: botLabelYs[i] ?? place.y + place.height / 2,
    };
    nodes.push(node);
    botNodeById.set(entry.bot.botId, node);
  }

  // Layer 2: positive-flow Cost Structure buckets with enforced >= 18px spacing between small category labels
  const bucketTotals = BUCKET_ORDER.map((key) => ({
    key,
    meta: BUCKET_META[key],
    value: activeBots.reduce((sum, entry) => sum + entry.buckets[key], 0),
  })).filter((b) => b.value > 0);

  const bucketPlacements = stackColumnHeights(
    bucketTotals.map((b) => b.value),
    totalValue,
    usableH,
    padTop,
    { minGap: SANKEY_BUCKET_MIN_GAP, minBarHeight: 14 },
  );
  const bucketLabelYs = computeNonOverlappingLabelYs(
    bucketPlacements,
    SANKEY_BUCKET_LABEL_MIN_STEP,
    padTop + 12,
    height - 18,
  );
  const bucketNodeByKey = new Map<SankeyBucketKey, TokenSankeyNode>();
  for (let i = 0; i < bucketTotals.length; i++) {
    const b = bucketTotals[i]!;
    const place = bucketPlacements[i]!;
    const node: TokenSankeyNode = {
      id: `bucket:${b.key}`,
      layer: 2,
      kind: "bucket",
      bucketKey: b.key,
      label: b.meta.label,
      shortLabel: b.meta.shortLabel,
      color: b.meta.color,
      value: b.value,
      share: b.value / totalValue,
      x: x2,
      y: place.y,
      width: nodeWidth,
      height: place.height,
      labelY: bucketLabelYs[i] ?? place.y + place.height / 2,
    };
    nodes.push(node);
    bucketNodeByKey.set(b.key, node);
  }

  // Layer 0 -> Layer 1 links (Root -> Bot)
  let rootOutOffset = 0;
  for (const entry of activeBots) {
    const botNode = botNodeById.get(entry.bot.botId)!;
    const srcThickness = (entry.flowValue / rootNode.value) * rootNode.height;
    const y0Top = rootNode.y + rootOutOffset;
    const y0Bot = y0Top + srcThickness;
    const y1Top = botNode.y;
    const y1Bot = botNode.y + botNode.height;
    rootOutOffset += srcThickness;

    links.push({
      id: `link:root->${entry.bot.botId}`,
      layer: 0,
      sourceId: rootNode.id,
      targetId: botNode.id,
      botId: entry.bot.botId,
      color: entry.color,
      value: entry.flowValue,
      shareOfTotal: entry.flowValue / totalValue,
      shareOfBot: 1,
      path: buildSankeyRibbonPath(
        rootNode.x + rootNode.width,
        y0Top,
        y0Bot,
        botNode.x,
        y1Top,
        y1Bot,
      ),
      sourceY: (y0Top + y0Bot) / 2,
      targetY: (y1Top + y1Bot) / 2,
    });
  }

  // Layer 1 -> Layer 2 links (Bot -> Bucket)
  const bucketInOffset = new Map<SankeyBucketKey, number>();
  for (const b of bucketTotals) {
    bucketInOffset.set(b.key, 0);
  }

  for (const entry of activeBots) {
    const botNode = botNodeById.get(entry.bot.botId)!;
    let botOutOffset = 0;
    for (const b of bucketTotals) {
      const val = entry.buckets[b.key];
      if (val <= 0) continue;
      const bucketNode = bucketNodeByKey.get(b.key)!;
      const srcThickness = (val / botNode.value) * botNode.height;
      const tgtThickness = (val / bucketNode.value) * bucketNode.height;
      const y0Top = botNode.y + botOutOffset;
      const y0Bot = y0Top + srcThickness;
      const curBucketOffset = bucketInOffset.get(b.key) ?? 0;
      const y1Top = bucketNode.y + curBucketOffset;
      const y1Bot = y1Top + tgtThickness;

      botOutOffset += srcThickness;
      bucketInOffset.set(b.key, curBucketOffset + tgtThickness);

      links.push({
        id: `link:${entry.bot.botId}->${b.key}`,
        layer: 1,
        sourceId: botNode.id,
        targetId: bucketNode.id,
        botId: entry.bot.botId,
        bucketKey: b.key,
        color: bucketNode.color,
        value: val,
        shareOfTotal: val / totalValue,
        shareOfBot: val / botNode.value,
        path: buildSankeyRibbonPath(
          botNode.x + botNode.width,
          y0Top,
          y0Bot,
          bucketNode.x,
          y1Top,
          y1Bot,
        ),
        sourceY: (y0Top + y0Bot) / 2,
        targetY: (y1Top + y1Bot) / 2,
      });
    }
  }

  return {
    metric,
    width,
    height,
    totalValue,
    nodes,
    links,
    botShares,
  };
}

export function TokenFinOpsSankey({
  trace,
  metric,
  mode,
  selectedBotId,
  onSelectBot,
}: TokenFinOpsSankeyProps) {
  const [hoveredBotId, setHoveredBotId] = useState<string | null>(null);
  const [hoverDetail, setHoverDetail] = useState<string | null>(null);

  const layout = useMemo(() => computeTokenSankeyLayout(trace, metric), [trace, metric]);
  const activeHighlightBotId = hoveredBotId ?? selectedBotId ?? null;
  const metricLabel = TOKEN_METRIC_LABELS[metric];

  if (trace.bots.length === 0) {
    return (
      <div
        style={{
          padding: "14px 12px",
          borderRadius: "var(--radius-md)",
          border: "1px dashed var(--border-hairline)",
          color: "var(--text-muted)",
          fontSize: "var(--font-size-sm)",
          textAlign: "center",
        }}
      >
        暂无 Token 成本数据
      </div>
    );
  }

  if (mode === "compact") {
    const positiveShares = layout.botShares.filter((b) => b.flowShare > 0);
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
        {/* Horizontal stacked proportion bar */}
        <div
          style={{
            display: "flex",
            width: "100%",
            height: 10,
            borderRadius: 999,
            overflow: "hidden",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            gap: positiveShares.length > 1 ? 1 : 0,
          }}
          role="group"
          aria-label={`Token ${metricLabel}占比分布（含模型输出）`}
        >
          {positiveShares.length === 0 ? (
            <div style={{ width: "100%", height: "100%", background: "var(--bg-subtle)" }} />
          ) : (
            positiveShares.map((item) => {
              const pct = Math.max(2, Number((item.flowShare * 100).toFixed(1)));
              const isSelected = selectedBotId === item.botId;
              const dimmed = Boolean(activeHighlightBotId && activeHighlightBotId !== item.botId);
              return (
                <button
                  key={item.botId}
                  type="button"
                  onClick={() => onSelectBot(item.botId)}
                  onMouseEnter={() => setHoveredBotId(item.botId)}
                  onMouseLeave={() => setHoveredBotId(null)}
                  title={`${item.name} · ${metricLabel}（含模型输出）${formatTokenCompact(item.flowValue)} (${Math.round(item.flowShare * 100)}%) · 缓存命中 ${Math.round(item.cacheHitRatio * 100)}%`}
                  style={{
                    flex: `${pct} 0 0%`,
                    minWidth: 4,
                    height: "100%",
                    border: "none",
                    padding: 0,
                    cursor: "pointer",
                    background: item.color,
                    opacity: dimmed ? 0.34 : isSelected ? 1 : 0.9,
                    transition: "opacity 140ms ease, filter 140ms ease",
                  }}
                />
              );
            })
          )}
        </div>

        {/* Clickable Bot legend chips */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {layout.botShares.map((item) => {
            const isSelected = selectedBotId === item.botId;
            const sharePct = Math.round(item.flowShare * 100);
            return (
              <button
                key={item.botId}
                type="button"
                onClick={() => onSelectBot(item.botId)}
                onMouseEnter={() => setHoveredBotId(item.botId)}
                onMouseLeave={() => setHoveredBotId(null)}
                title={`${item.name} · ${metricLabel}（含模型输出）: ${item.flowValue.toLocaleString()} (${sharePct}%) · 缓存命中 ${Math.round(item.cacheHitRatio * 100)}%`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "3px 8px",
                  borderRadius: "var(--radius-sm)",
                  border: isSelected
                    ? `1px solid ${item.color}`
                    : "1px solid var(--border-hairline)",
                  background: isSelected
                    ? `color-mix(in srgb, ${item.color} 14%, var(--bg-surface))`
                    : "var(--bg-surface)",
                  color: "var(--text-primary)",
                  fontSize: "var(--font-size-xs)",
                  cursor: "pointer",
                  maxWidth: "100%",
                  transition: "border-color 120ms ease, background-color 120ms ease",
                }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 999,
                    background: item.color,
                    flexShrink: 0,
                  }}
                />
                <span
                  style={{
                    fontWeight: isSelected ? 600 : 500,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: 112,
                  }}
                >
                  {item.name}
                </span>
                <span className="mono" style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                  {formatTokenCompact(item.flowValue)}
                </span>
                <span style={{ color: "var(--text-muted)" }}>{sharePct}%</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Expanded 3-layer SVG Sankey Flow Diagram
  if (layout.totalValue <= 0) {
    return (
      <div
        style={{
          padding: "24px 16px",
          borderRadius: "var(--radius-md)",
          border: "1px dashed var(--border-hairline)",
          background: "var(--bg-subtle)",
          color: "var(--text-muted)",
          fontSize: "var(--font-size-sm)",
          textAlign: "center",
        }}
      >
        当前任务暂无可统计的 Token 流向数据（{metricLabel}）
      </div>
    );
  }

  const rootNode = layout.nodes.find((n) => n.layer === 0);
  const botNodes = layout.nodes.filter((n) => n.layer === 1);
  const bucketNodes = layout.nodes.filter((n) => n.layer === 2);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <div
        style={{
          border: "1px solid var(--border-hairline)",
          borderRadius: "var(--radius-md)",
          background: "var(--bg-surface)",
          padding: "8px 10px 6px",
          overflow: "hidden",
        }}
      >
        <svg
          className="nous-sankey-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label={`Token ${metricLabel} 三层桑基流向图（含模型输出）`}
        >
          {/* Column headers */}
          {rootNode && (
            <text
              x={rootNode.x + rootNode.width / 2}
              y={16}
              textAnchor="middle"
              className="nous-sankey-col-header"
            >
              任务总量
            </text>
          )}
          {botNodes[0] && (
            <text
              x={botNodes[0].x + botNodes[0].width / 2}
              y={16}
              textAnchor="middle"
              className="nous-sankey-col-header"
            >
              协作 Bot
            </text>
          )}
          {bucketNodes[0] && (
            <text
              x={bucketNodes[0].x + bucketNodes[0].width / 2}
              y={16}
              textAnchor="middle"
              className="nous-sankey-col-header"
            >
              成本结构
            </text>
          )}

          {/* Smooth cubic Bezier Sankey ribbons */}
          <g>
            {layout.links.map((link) => {
              const isHighlighted = !activeHighlightBotId || activeHighlightBotId === link.botId;
              const isExactSelected = activeHighlightBotId === link.botId;
              const botName =
                trace.bots.find((b) => b.botId === link.botId)?.name ?? link.botId;
              const bucketLabel = link.bucketKey ? BUCKET_META[link.bucketKey].label : "总量分配";
              const sharePct = (link.shareOfTotal * 100).toFixed(1);
              const detailText = `${botName} → ${bucketLabel}: ${formatTokenCompact(link.value)} (${sharePct}%)`;

              return (
                <path
                  key={link.id}
                  d={link.path}
                  fill={link.color}
                  fillOpacity={isExactSelected ? 0.56 : isHighlighted ? 0.34 : 0.1}
                  className="nous-sankey-link"
                  onClick={() => onSelectBot(link.botId)}
                  onMouseEnter={() => {
                    setHoveredBotId(link.botId);
                    setHoverDetail(detailText);
                  }}
                  onMouseLeave={() => {
                    setHoveredBotId(null);
                    setHoverDetail(null);
                  }}
                >
                  <title>{`${detailText} (${link.value.toLocaleString()})`}</title>
                </path>
              );
            })}
          </g>

          {/* Layer 0: Root total node */}
          {rootNode && (
            <g
              onMouseEnter={() =>
                setHoverDetail(
                  `任务总量 (${metricLabel} · 含模型输出): ${formatTokenCompact(rootNode.value)} · 缓存命中 ${Math.round((rootNode.cacheHitRatio ?? 0) * 100)}%`,
                )
              }
              onMouseLeave={() => setHoverDetail(null)}
            >
              <rect
                x={rootNode.x}
                y={rootNode.y}
                width={rootNode.width}
                height={rootNode.height}
                rx={3}
                fill={rootNode.color}
              >
                <title>
                  {`任务总量 (${metricLabel} · 含模型输出): ${rootNode.value.toLocaleString()} · 缓存命中 ${Math.round((rootNode.cacheHitRatio ?? 0) * 100)}%`}
                </title>
              </rect>
              <text
                x={rootNode.x - 8}
                y={rootNode.labelY - 10}
                textAnchor="end"
                className="nous-sankey-label-primary"
              >
                {metricLabel}
              </text>
              <text
                x={rootNode.x - 8}
                y={rootNode.labelY + 5}
                textAnchor="end"
                className="nous-sankey-label-mono"
              >
                {formatTokenCompact(rootNode.value)}
              </text>
              <text
                x={rootNode.x - 8}
                y={rootNode.labelY + 18}
                textAnchor="end"
                style={{ fill: "var(--text-muted)", fontSize: 9.5 }}
              >
                含模型输出
              </text>
            </g>
          )}

          {/* Layer 1: Bot nodes */}
          {botNodes.map((node) => {
            const botId = node.botId!;
            const isSelected = selectedBotId === botId;
            const dimmed = Boolean(activeHighlightBotId && activeHighlightBotId !== botId);
            const sharePct = Math.round(node.share * 100);
            const cachePct = Math.round((node.cacheHitRatio ?? 0) * 100);
            const detailText = `${node.label}: ${formatTokenCompact(node.value)} (${sharePct}%) · 缓存命中 ${cachePct}%`;

            return (
              <g
                key={node.id}
                role="button"
                tabIndex={0}
                className="nous-sankey-node"
                style={{ opacity: dimmed ? 0.58 : 1 }}
                onClick={() => onSelectBot(botId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectBot(botId);
                  }
                }}
                onMouseEnter={() => {
                  setHoveredBotId(botId);
                  setHoverDetail(detailText);
                }}
                onMouseLeave={() => {
                  setHoveredBotId(null);
                  setHoverDetail(null);
                }}
              >
                <rect
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx={3}
                  fill={node.color}
                  stroke={isSelected ? "var(--text-primary)" : "none"}
                  strokeWidth={isSelected ? 1.5 : 0}
                >
                  <title>{`${detailText} (${node.value.toLocaleString()})`}</title>
                </rect>
                <text
                  x={node.x + node.width + 7}
                  y={node.labelY - 2}
                  textAnchor="start"
                  className="nous-sankey-label-primary"
                >
                  {node.shortLabel}
                </text>
                <text
                  x={node.x + node.width + 7}
                  y={node.labelY + 11}
                  textAnchor="start"
                  className="nous-sankey-label-mono"
                >
                  {`${formatTokenCompact(node.value)} · ${sharePct}%`}
                </text>
              </g>
            );
          })}

          {/* Layer 2: Cost structure bucket nodes */}
          {bucketNodes.map((node) => {
            const sharePct = Math.round(node.share * 100);
            const detailText = `${node.label}: ${formatTokenCompact(node.value)} (${sharePct}%)`;
            return (
              <g
                key={node.id}
                onMouseEnter={() => setHoverDetail(detailText)}
                onMouseLeave={() => setHoverDetail(null)}
              >
                <rect
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx={3}
                  fill={node.color}
                >
                  <title>{`${detailText} (${node.value.toLocaleString()})`}</title>
                </rect>
                <text
                  x={node.x + node.width + 8}
                  y={node.labelY - 2}
                  textAnchor="start"
                  className="nous-sankey-label-primary"
                >
                  {node.shortLabel}
                </text>
                <text
                  x={node.x + node.width + 8}
                  y={node.labelY + 11}
                  textAnchor="start"
                  className="nous-sankey-label-mono"
                >
                  {`${formatTokenCompact(node.value)} · ${sharePct}%`}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Live hover readout & bucket legend */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingTop: 4,
            borderTop: "1px solid var(--border-hairline)",
            fontSize: "var(--font-size-xs)",
            color: "var(--text-muted)",
            flexWrap: "wrap",
          }}
        >
          <span
            style={{
              color: hoverDetail ? "var(--text-primary)" : "var(--text-muted)",
              fontWeight: hoverDetail ? 500 : 400,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {hoverDetail ??
              (metric === "weighted"
                ? "权重口径（含模型输出）：缓存×0.1 · 净新增×1.0 · 输出×4.0（点击 Bot 节点联动高亮）"
                : metric === "uncached"
                  ? "净新增口径（含模型输出）：排除缓存读取，聚焦真实新增输入与输出"
                  : "毛输入口径（含模型输出）：完整展示缓存读取 + 净新增输入 + 模型输出")}
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
            {bucketNodes.map((b) => (
              <span
                key={b.id}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 2,
                    background: b.color,
                    display: "inline-block",
                  }}
                />
                {b.shortLabel}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Synced clickable Bot chips below expanded Sankey (strictly unified flowValue & flowShare) */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {layout.botShares.map((item) => {
          const isSelected = selectedBotId === item.botId;
          const sharePct = Math.round(item.flowShare * 100);
          return (
            <button
              key={item.botId}
              type="button"
              onClick={() => onSelectBot(item.botId)}
              onMouseEnter={() => setHoveredBotId(item.botId)}
              onMouseLeave={() => setHoveredBotId(null)}
              title={`${item.name} · ${metricLabel}（含模型输出）: ${item.flowValue.toLocaleString()} (${sharePct}%) · 缓存命中 ${Math.round(item.cacheHitRatio * 100)}%`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "3px 8px",
                borderRadius: "var(--radius-sm)",
                border: isSelected
                  ? `1px solid ${item.color}`
                  : "1px solid var(--border-hairline)",
                background: isSelected
                  ? `color-mix(in srgb, ${item.color} 14%, var(--bg-surface))`
                  : "var(--bg-surface)",
                color: "var(--text-primary)",
                fontSize: "var(--font-size-xs)",
                cursor: "pointer",
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  background: item.color,
                  flexShrink: 0,
                }}
              />
              <span style={{ fontWeight: isSelected ? 600 : 500 }}>{item.name}</span>
              <span className="mono" style={{ color: "var(--text-secondary)", fontWeight: 600 }}>
                {formatTokenCompact(item.flowValue)}
              </span>
              <span style={{ color: "var(--text-muted)" }}>{sharePct}%</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
