import { useEffect, useId, useMemo, useRef, useState } from "react";
import { GitFork, Server, X } from "lucide-react";
import type { TaskTraceBot, TaskTraceEdge, TaskTraceResponse } from "../lib/api.js";
import {
  formatTokenCompact,
  getTokenMetricValue,
  sanitizeSessionTitle,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../lib/rollover-chains.js";
import { getBotVizColor } from "./TokenFinOpsSankey.js";

export interface TaskCollaborationGraphProps {
  trace: TaskTraceResponse;
  activeSessionId?: string | null;
  selectedBotId?: string | null;
  metric: TokenMetricMode;
  mode: "compact" | "expanded";
  onSelectBot: (botId: string) => void;
}

export interface CollaborationHostBoxLayout {
  hostId: string;
  label: string;
  botCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CollaborationBotNodeLayout {
  bot: TaskTraceBot;
  botIndex: number;
  hostId: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CollaborationEdgeLayout {
  id: string;
  edge: TaskTraceEdge;
  fromBotName: string;
  toBotName: string;
  delegationPath: string;
  reportPath: string | null;
  badgeX: number;
  badgeY: number;
}

export interface CollaborationGraphLayout {
  mode: "compact" | "expanded";
  width: number;
  height: number;
  hosts: CollaborationHostBoxLayout[];
  nodes: CollaborationBotNodeLayout[];
  edges: CollaborationEdgeLayout[];
}

function evalCubicBezier(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number,
): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function formatRoundClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "--:--";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatForkEdgeLabel(edge: TaskTraceEdge): string {
  if (edge.rounds.length === 1) {
    const turn = edge.rounds[0]?.forkedAtTurn;
    return typeof turn === "number" ? `Fork @ T${turn}` : "Fork";
  }
  const latestTurn = edge.rounds[edge.rounds.length - 1]?.forkedAtTurn;
  if (typeof latestTurn === "number") {
    return `Fork ×${edge.roundCount} @ T${latestTurn}`;
  }
  return `Fork ×${edge.roundCount}`;
}

function formatEdgeNativeTooltip(edge: TaskTraceEdge, fromName: string, toName: string): string {
  if (edge.kind === "fork") {
    const header = `${fromName} ⑂ ${toName} · 无损分叉共 ${edge.roundCount} 次`;
    if (edge.rounds.length === 0) return header;
    const lines = edge.rounds.map((r) => {
      const turnLabel = typeof r.forkedAtTurn === "number" ? `Fork @ T${r.forkedAtTurn}` : "Fork";
      const summary = sanitizeSessionTitle(r.title ?? "", 44) || r.sessionId.slice(0, 12);
      return `#${r.roundIndex} [${formatRoundClock(r.createdAt)}] ${turnLabel} · ${summary}`;
    });
    return [header, ...lines].join("\n");
  }
  const header = `${fromName} → ${toName} · 发起派活/续派共 ${edge.roundCount} 轮${
    edge.reportCount > 0 ? ` · 回传 ${edge.reportCount} 次` : ""
  }`;
  if (edge.rounds.length === 0) return header;
  const lines = edge.rounds.map((r) => {
    const kindLabel = r.isContinuation ? "续派" : "新建";
    const summary = sanitizeSessionTitle(r.title ?? "", 44) || r.sessionId.slice(0, 12);
    return `#${r.roundIndex} [${formatRoundClock(r.createdAt)}] ${kindLabel} · ${summary}`;
  });
  return [header, ...lines].join("\n");
}

export const COLLAB_EXPANDED_MIN_WIDTH = 520;

/**
 * Pure deterministic layout engine placing host groups, Bot cards, and delegation/report Bezier paths.
 * - `compact`: stacks host boxes vertically inside narrow panes (~280-519px) with zero horizontal overflow.
 * - `expanded`: arranges host boxes left-to-right as a wide cross-host DAG; automatically falls back to
 *   vertical-stacked `compact` layout whenever measured `containerWidth < 520` so cards never overflow.
 */
export function computeCollaborationGraphLayout(
  trace: TaskTraceResponse,
  mode: "compact" | "expanded",
  containerWidth?: number,
): CollaborationGraphLayout {
  const effectiveMode: "compact" | "expanded" =
    mode === "expanded" &&
    typeof containerWidth === "number" &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0 &&
    containerWidth < COLLAB_EXPANDED_MIN_WIDTH
      ? "compact"
      : mode;
  const defaultWidth = effectiveMode === "compact" ? 360 : 660;
  const minWidth = effectiveMode === "compact" ? 280 : COLLAB_EXPANDED_MIN_WIDTH;
  const width = Math.max(minWidth, Math.round(containerWidth ?? defaultWidth));

  if (trace.bots.length === 0) {
    return {
      mode: effectiveMode,
      width,
      height: 88,
      hosts: [],
      nodes: [],
      edges: [],
    };
  }

  // Group bots by `nodeId || "local"` preserving deterministic first-appearance order (root host first)
  const hostOrder: string[] = [];
  const hostGroups = new Map<
    string,
    { label: string; items: Array<{ bot: TaskTraceBot; botIndex: number }> }
  >();

  trace.bots.forEach((bot, botIndex) => {
    const hostId = bot.nodeId?.trim() || "local";
    const existing = hostGroups.get(hostId);
    if (existing) {
      existing.items.push({ bot, botIndex });
    } else {
      hostOrder.push(hostId);
      hostGroups.set(hostId, {
        label: bot.nodeName?.trim() || hostId,
        items: [{ bot, botIndex }],
      });
    }
  });

  const hosts: CollaborationHostBoxLayout[] = [];
  const nodes: CollaborationBotNodeLayout[] = [];

  if (effectiveMode === "compact") {
    const outerPad = 4;
    const hostW = Math.max(240, width - outerPad * 2);
    const hostPadX = 10;
    const hostHeaderH = 38;
    const hostPadBottom = 10;
    const hostGapY = 48;
    const cardH = 74;
    const cardGapX = 10;
    const cardGapY = 26;

    let cursorY = outerPad;
    for (const hostId of hostOrder) {
      const group = hostGroups.get(hostId)!;
      const count = group.items.length;
      const cols = count === 1 ? 1 : 2;
      const rows = Math.ceil(count / cols);
      const innerW = hostW - hostPadX * 2;
      const cardW =
        cols === 1
          ? Math.min(232, innerW)
          : Math.max(112, Math.floor((innerW - cardGapX) / 2));
      const hostH =
        hostHeaderH + rows * cardH + Math.max(0, rows - 1) * cardGapY + hostPadBottom;

      hosts.push({
        hostId,
        label: group.label,
        botCount: count,
        x: outerPad,
        y: cursorY,
        width: hostW,
        height: hostH,
      });

      group.items.forEach(({ bot, botIndex }, idx) => {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const rowItemCount = Math.min(cols, count - row * cols);
        const rowTotalW = rowItemCount * cardW + Math.max(0, rowItemCount - 1) * cardGapX;
        const rowStartX = outerPad + hostPadX + Math.round((innerW - rowTotalW) / 2);

        nodes.push({
          bot,
          botIndex,
          hostId,
          color: getBotVizColor(botIndex),
          x: rowStartX + col * (cardW + cardGapX),
          y: cursorY + hostHeaderH + row * (cardH + cardGapY),
          width: cardW,
          height: cardH,
        });
      });

      cursorY += hostH + hostGapY;
    }

    const totalHeight = Math.max(96, cursorY - hostGapY + outerPad);
    const edges = computeEdgeLayouts(trace.edges, nodes, hosts);
    return {
      mode: effectiveMode,
      width,
      height: totalHeight,
      hosts,
      nodes,
      edges,
    };
  }

  // Expanded mode: left-to-right cross-host DAG
  const outerPad = 6;
  const hostHeaderH = 32;
  const hostPadX = 12;
  const hostPadBottom = 12;
  const cardH = 80;
  const cardGapY = 20;

  if (hostOrder.length === 1) {
    const hostId = hostOrder[0]!;
    const group = hostGroups.get(hostId)!;
    const count = group.items.length;
    const hostW = width - outerPad * 2;
    const innerW = hostW - hostPadX * 2;
    const cols = Math.min(3, count);
    const rows = Math.ceil(count / cols);
    const cardGapX = count > 1 ? Math.min(54, Math.max(28, Math.round(innerW * 0.08))) : 0;
    const cardW =
      cols === 1
        ? Math.min(256, innerW)
        : Math.max(140, Math.floor((innerW - cardGapX * (cols - 1)) / cols));
    const rowGapY = 36;
    const hostH =
      hostHeaderH + rows * cardH + Math.max(0, rows - 1) * rowGapY + hostPadBottom;

    hosts.push({
      hostId,
      label: group.label,
      botCount: count,
      x: outerPad,
      y: outerPad,
      width: hostW,
      height: hostH,
    });

    group.items.forEach(({ bot, botIndex }, idx) => {
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const rowCount = Math.min(cols, count - row * cols);
      const rowW = rowCount * cardW + Math.max(0, rowCount - 1) * cardGapX;
      const startX = outerPad + hostPadX + Math.round((innerW - rowW) / 2);
      nodes.push({
        bot,
        botIndex,
        hostId,
        color: getBotVizColor(botIndex),
        x: startX + col * (cardW + cardGapX),
        y: outerPad + hostHeaderH + row * (cardH + rowGapY),
        width: cardW,
        height: cardH,
      });
    });

    const totalHeight = hostH + outerPad * 2;
    const edges = computeEdgeLayouts(trace.edges, nodes, hosts);
    return {
      mode: effectiveMode,
      width,
      height: totalHeight,
      hosts,
      nodes,
      edges,
    };
  }

  // Multi-host expanded grid (2 columns under 680px, up to 3 columns on wider canvases)
  const hostCols = width < 680 ? Math.min(2, hostOrder.length) : Math.min(3, hostOrder.length);
  const hostGapX = Math.max(58, Math.min(92, Math.round(width * 0.12)));
  const hostGapY = 44;
  const hostW = Math.max(168, Math.floor((width - outerPad * 2 - hostGapX * (hostCols - 1)) / hostCols));
  const cardW = Math.max(140, hostW - hostPadX * 2);

  const hostRows: string[][] = [];
  for (let i = 0; i < hostOrder.length; i += hostCols) {
    hostRows.push(hostOrder.slice(i, i + hostCols));
  }

  let layoutWidth = width;
  for (const rowHosts of hostRows) {
    const neededW =
      rowHosts.length * hostW + Math.max(0, rowHosts.length - 1) * hostGapX + outerPad * 2;
    if (neededW > layoutWidth) layoutWidth = neededW;
  }

  let cursorY = outerPad;
  for (const rowHosts of hostRows) {
    const rowNaturalHeights = rowHosts.map((hId) => {
      const n = hostGroups.get(hId)!.items.length;
      return hostHeaderH + n * cardH + Math.max(0, n - 1) * cardGapY + hostPadBottom;
    });
    const rowHeight = Math.max(...rowNaturalHeights);
    const totalRowW = rowHosts.length * hostW + Math.max(0, rowHosts.length - 1) * hostGapX;
    const rowStartX = Math.max(outerPad, outerPad + Math.round((layoutWidth - outerPad * 2 - totalRowW) / 2));

    rowHosts.forEach((hostId, colIdx) => {
      const group = hostGroups.get(hostId)!;
      const hx = rowStartX + colIdx * (hostW + hostGapX);

      hosts.push({
        hostId,
        label: group.label,
        botCount: group.items.length,
        x: hx,
        y: cursorY,
        width: hostW,
        height: rowHeight,
      });

      const stackH =
        group.items.length * cardH + Math.max(0, group.items.length - 1) * cardGapY;
      const usableInnerH = rowHeight - hostHeaderH - hostPadBottom;
      const startY = cursorY + hostHeaderH + Math.max(0, Math.round((usableInnerH - stackH) / 2));

      group.items.forEach(({ bot, botIndex }, idx) => {
        nodes.push({
          bot,
          botIndex,
          hostId,
          color: getBotVizColor(botIndex),
          x: hx + hostPadX,
          y: startY + idx * (cardH + cardGapY),
          width: cardW,
          height: cardH,
        });
      });
    });

    cursorY += rowHeight + hostGapY;
  }

  const totalHeight = Math.max(120, cursorY - hostGapY + outerPad);
  const edges = computeEdgeLayouts(trace.edges, nodes, hosts);
  return {
    mode: effectiveMode,
    width: layoutWidth,
    height: totalHeight,
    hosts,
    nodes,
    edges,
  };
}

/**
 * Conservatively estimates the right X edge of `.nous-trace-host-header` pill inside `host`
 * (`left: 8px`, 10px server icon + 5px gap + 14px horizontal padding + label glyphs).
 */
export function estimateHostHeaderPillRight(host: CollaborationHostBoxLayout): number {
  let textPx = 0;
  for (const ch of host.label) {
    textPx += ch.charCodeAt(0) > 0x2e7f ? 11.5 : 7.0;
  }
  const pillWidth = Math.min(Math.max(48, host.width - 16), Math.ceil(textPx + 34));
  return host.x + 8 + pillWidth;
}

function computeEdgeLayouts(
  rawEdges: readonly TaskTraceEdge[],
  nodes: readonly CollaborationBotNodeLayout[],
  hosts: readonly CollaborationHostBoxLayout[],
): CollaborationEdgeLayout[] {
  const nodeByBotId = new Map<string, CollaborationBotNodeLayout>();
  for (const n of nodes) {
    nodeByBotId.set(n.bot.botId, n);
  }
  const hostById = new Map<string, CollaborationHostBoxLayout>();
  for (const h of hosts) {
    hostById.set(h.hostId, h);
  }

  const pairSet = new Set<string>();
  for (const e of rawEdges) {
    pairSet.add(`${e.fromBotId}->${e.toBotId}`);
  }

  const layouts: CollaborationEdgeLayout[] = [];

  for (let idx = 0; idx < rawEdges.length; idx++) {
    const edge = rawEdges[idx]!;
    const from = nodeByBotId.get(edge.fromBotId);
    const to = nodeByBotId.get(edge.toBotId);
    if (!from || !to) continue;

    const id = `edge:${edge.fromBotId}->${edge.toBotId}:${idx}`;
    const hasReport = edge.reportCount > 0;
    const hasReverse =
      edge.fromBotId !== edge.toBotId && pairSet.has(`${edge.toBotId}->${edge.fromBotId}`);

    // Case 1: Self-loop
    if (edge.fromBotId === edge.toBotId) {
      const rx = from.x + from.width;
      const y1 = from.y + 18;
      const y2 = from.y + from.height - 18;
      const cx = rx + 26;
      const delegationPath = `M ${rx} ${y1} C ${cx} ${y1 - 8}, ${cx} ${y2 + 8}, ${rx} ${y2}`;
      layouts.push({
        id,
        edge,
        fromBotName: from.bot.name,
        toBotName: to.bot.name,
        delegationPath,
        reportPath: null,
        badgeX: rx + 18,
        badgeY: (y1 + y2) / 2,
      });
      continue;
    }

    const fromCx = from.x + from.width / 2;
    const fromCy = from.y + from.height / 2;
    const toCx = to.x + to.width / 2;
    const toCy = to.y + to.height / 2;
    const dx = toCx - fromCx;
    const dy = toCy - fromCy;

    const isHorizontal = Math.abs(dx) >= Math.abs(dy);

    if (isHorizontal) {
      const goingRight = dx >= 0;
      const x1 = goingRight ? from.x + from.width : from.x;
      const x2 = goingRight ? to.x : to.x + to.width;
      const laneShift = hasReverse ? (goingRight ? -10 : 10) : hasReport ? -5 : 0;
      const y1 = fromCy + laneShift;
      const y2 = toCy + laneShift;
      const sameRow = Math.abs(fromCy - toCy) < 16;

      let c1x: number;
      let c1y: number;
      let c2x: number;
      let c2y: number;
      if (sameRow && Math.abs(x2 - x1) < 36) {
        // Tight side-by-side cards (compact mode intra-host): subtle upward arch
        const midX = (x1 + x2) / 2;
        c1x = midX;
        c1y = y1 - 14;
        c2x = midX;
        c2y = y2 - 14;
      } else {
        const midX = (x1 + x2) / 2;
        c1x = midX;
        c1y = y1;
        c2x = midX;
        c2y = y2;
      }

      const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const tBadge = 0.54;
      const badgeX = evalCubicBezier(x1, c1x, c2x, x2, tBadge);
      const badgeY = evalCubicBezier(y1, c1y, c2y, y2, tBadge);

      let reportPath: string | null = null;
      if (hasReport) {
        const ry1 = toCy + (hasReverse ? (goingRight ? 12 : -12) : 8);
        const ry2 = fromCy + (hasReverse ? (goingRight ? 12 : -12) : 8);
        const midX = (x1 + x2) / 2;
        const rc1y = sameRow && Math.abs(x2 - x1) < 36 ? ry1 + 14 : ry1;
        const rc2y = sameRow && Math.abs(x2 - x1) < 36 ? ry2 + 14 : ry2;
        reportPath = `M ${x2.toFixed(1)} ${ry1.toFixed(1)} C ${midX.toFixed(1)} ${rc1y.toFixed(1)}, ${midX.toFixed(1)} ${rc2y.toFixed(1)}, ${x1.toFixed(1)} ${ry2.toFixed(1)}`;
      }

      layouts.push({
        id,
        edge,
        fromBotName: from.bot.name,
        toBotName: to.bot.name,
        delegationPath,
        reportPath,
        badgeX,
        badgeY,
      });
    } else {
      const goingDown = dy >= 0;
      const y1 = goingDown ? from.y + from.height : from.y;
      const y2 = goingDown ? to.y : to.y + to.height;
      const xShift = hasReverse ? (goingDown ? -12 : 12) : hasReport ? -6 : 0;
      let x1 = fromCx + xShift;
      let x2 = toCx + xShift;
      let c1x = x1;
      let c2x = x2;
      const midY = (y1 + y2) / 2;
      let c1y = midY;
      let c2y = midY;

      const isCrossHost = from.hostId !== to.hostId;
      const targetHost = isCrossHost
        ? hostById.get(goingDown ? to.hostId : from.hostId)
        : undefined;
      const entryNode = goingDown ? to : from;
      let headerClearanceX: number | null = null;

      if (targetHost && entryNode.y - targetHost.y <= 52) {
        const pillRight = estimateHostHeaderPillRight(targetHost);
        const clearanceX = pillRight + 10;
        const cardLeftSafe = entryNode.x + 14;
        const cardRightSafe = entryNode.x + entryNode.width - 14;
        const baseEntryX = goingDown ? x2 : x1;

        if (baseEntryX < clearanceX) {
          headerClearanceX = clearanceX;
          if (cardRightSafe >= clearanceX) {
            const shifted = Math.min(cardRightSafe, Math.max(cardLeftSafe, clearanceX + 2));
            if (goingDown) {
              x2 = hasReport ? Math.max(clearanceX, shifted - 5) : shifted;
              c2x = x2;
              if (x1 < clearanceX) {
                c1x = Math.max(x1, clearanceX);
              }
            } else {
              x1 = hasReport ? Math.max(clearanceX, shifted - 5) : shifted;
              c1x = x1;
              if (x2 < clearanceX) {
                c2x = Math.max(x2, clearanceX);
              }
            }
          } else {
            const edgeAnchor = Math.max(cardLeftSafe, cardRightSafe);
            const bowX = Math.min(
              targetHost.x + targetHost.width - 6,
              Math.max(edgeAnchor, Math.min(entryNode.x + entryNode.width + 18, clearanceX + 4)),
            );
            if (goingDown) {
              x2 = hasReport ? Math.max(cardLeftSafe, edgeAnchor - 4) : edgeAnchor;
              c2x = bowX;
              if (x1 < bowX) {
                c1x = Math.max(x1, bowX);
              }
            } else {
              x1 = hasReport ? Math.max(cardLeftSafe, edgeAnchor - 4) : edgeAnchor;
              c1x = bowX;
              if (x2 < bowX) {
                c2x = Math.max(x2, bowX);
              }
            }
          }
        }

        if (goingDown) {
          const fromHost = hostById.get(from.hostId);
          const gapTop = fromHost ? fromHost.y + fromHost.height : y1;
          const gapBottom = targetHost.y;
          const gapMid = gapBottom > gapTop ? (gapTop + gapBottom) / 2 : midY;
          c1y = gapMid;
          c2y = c2x > x2 + 1 ? targetHost.y + 28 : Math.min(gapBottom - 2, (gapMid + gapBottom) / 2);
        } else {
          const toHost = hostById.get(to.hostId);
          const gapTop = toHost ? toHost.y + toHost.height : y2;
          const gapBottom = targetHost.y;
          const gapMid = gapBottom > gapTop ? (gapTop + gapBottom) / 2 : midY;
          c1y = c1x > x1 + 1 ? targetHost.y + 28 : Math.min(gapBottom - 2, (gapMid + gapBottom) / 2);
          c2y = gapMid;
        }
      }

      const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const tBadge = targetHost ? (goingDown ? 0.46 : 0.54) : 0.56;
      const badgeX = evalCubicBezier(x1, c1x, c2x, x2, tBadge);
      const badgeY = evalCubicBezier(y1, c1y, c2y, y2, tBadge);

      let reportPath: string | null = null;
      if (hasReport) {
        const rxShift = hasReverse ? (goingDown ? 12 : -12) : 7;
        let rx1 = toCx + rxShift;
        let rx2 = fromCx + rxShift;
        let rc1x = rx1;
        let rc2x = rx2;
        if (headerClearanceX !== null) {
          if (goingDown) {
            rx1 = Math.min(to.x + to.width - 8, Math.max(rx1, x2 + 10));
            rc1x = Math.max(rx1, c2x + 6);
            rc2x = rx2 < headerClearanceX ? Math.max(rx2, headerClearanceX + 6) : rx2;
          } else {
            rx2 = Math.min(from.x + from.width - 8, Math.max(rx2, x1 + 10));
            rc2x = Math.max(rx2, c1x + 6);
            rc1x = rx1 < headerClearanceX ? Math.max(rx1, headerClearanceX + 6) : rx1;
          }
        }
        reportPath = `M ${rx1.toFixed(1)} ${y2.toFixed(1)} C ${rc1x.toFixed(1)} ${c2y.toFixed(1)}, ${rc2x.toFixed(1)} ${c1y.toFixed(1)}, ${rx2.toFixed(1)} ${y1.toFixed(1)}`;
      }

      layouts.push({
        id,
        edge,
        fromBotName: from.bot.name,
        toBotName: to.bot.name,
        delegationPath,
        reportPath,
        badgeX,
        badgeY,
      });
    }
  }

  // Gentle de-collision pass so adjacent `×N` badges never overlap
  for (let i = 0; i < layouts.length; i++) {
    for (let j = i + 1; j < layouts.length; j++) {
      const a = layouts[i]!;
      const b = layouts[j]!;
      if (Math.abs(a.badgeX - b.badgeX) < 30 && Math.abs(a.badgeY - b.badgeY) < 18) {
        a.badgeY -= 10;
        b.badgeY += 10;
      }
    }
  }

  return layouts;
}

export function TaskCollaborationGraph({
  trace,
  activeSessionId,
  selectedBotId,
  metric,
  mode,
  onSelectBot,
}: TaskCollaborationGraphProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const blueArrowId = `nous-arrow-blue-${uid}`;
  const greenArrowId = `nous-arrow-green-${uid}`;
  const purpleArrowId = `nous-arrow-purple-${uid}`;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number | undefined>(undefined);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [pinnedEdgeId, setPinnedEdgeId] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 0) {
        setMeasuredWidth((prev) => (prev === next ? prev : next));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setPinnedEdgeId(null);
    setHoveredEdgeId(null);
  }, [trace.rootSessionId]);

  const effectiveMode: "compact" | "expanded" =
    mode === "expanded" &&
    typeof measuredWidth === "number" &&
    measuredWidth > 0 &&
    measuredWidth < COLLAB_EXPANDED_MIN_WIDTH
      ? "compact"
      : mode;

  const layout = useMemo(
    () => computeCollaborationGraphLayout(trace, effectiveMode, measuredWidth),
    [trace, effectiveMode, measuredWidth],
  );

  const openEdgeId = pinnedEdgeId ?? hoveredEdgeId;
  const openEdgeLayout = openEdgeId
    ? layout.edges.find((item) => item.id === openEdgeId) ?? null
    : null;

  const metricLabel = TOKEN_METRIC_LABELS[metric];

  if (trace.bots.length === 0) {
    return (
      <div
        style={{
          padding: "16px 12px",
          borderRadius: "var(--radius-md)",
          border: "1px dashed var(--border-hairline)",
          color: "var(--text-muted)",
          fontSize: "var(--font-size-sm)",
          textAlign: "center",
        }}
      >
        暂无协作拓扑节点
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0, width: "100%" }}>
      {/* Top-right subtle legend */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 10,
          fontSize: "var(--font-size-xs)",
          color: "var(--text-muted)",
          flexWrap: "wrap",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 2,
              background: "#3b82f6",
              borderRadius: 1,
              display: "inline-block",
            }}
          />
          实线=委派
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: "2px dashed #10b981",
              display: "inline-block",
            }}
          />
          虚线=回传
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: "2px dashed #8b5cf6",
              display: "inline-block",
            }}
          />
          虚线=分叉 (Fork)
        </span>
        <span>↻=滚新</span>
      </div>

      {/* Measured topology wrapper: ResizeObserver tracks outer viewport width; overflowX: auto prevents bleed */}
      <div style={{ position: "relative", width: "100%", minWidth: 0 }}>
        <div
          ref={containerRef}
          style={{
            width: "100%",
            minWidth: 0,
            overflowX: "auto",
          }}
        >
          <div
            style={{
              position: "relative",
              width: layout.width,
              height: layout.height,
              margin: "0 auto",
            }}
          >
            {/* Layer 1: Dashed host grouping containers */}
            {layout.hosts.map((host) => (
              <div
                key={host.hostId}
                className="nous-trace-host-box"
                style={{
                  left: host.x,
                  top: host.y,
                  width: host.width,
                  height: host.height,
                }}
              >
                <div className="nous-trace-host-header" title={host.label}>
                  <Server size={10} style={{ flexShrink: 0, opacity: 0.8 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{host.label}</span>
                </div>
              </div>
            ))}

            {/* Layer 2: Delegation (solid blue) & report-back (dashed green) SVG edges (strict 1:1 coordinates) */}
            <svg
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: layout.width,
                height: layout.height,
                pointerEvents: "none",
                overflow: "visible",
              }}
              aria-hidden="true"
            >
          <defs>
            <marker
              id={blueArrowId}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#3b82f6" />
            </marker>
            <marker
              id={greenArrowId}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#10b981" />
            </marker>
            <marker
              id={purpleArrowId}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#8b5cf6" />
            </marker>
          </defs>

          {layout.edges.map((item) => {
            const isRelatedToSelected =
              !selectedBotId ||
              item.edge.fromBotId === selectedBotId ||
              item.edge.toBotId === selectedBotId;
            const isForkEdge = item.edge.kind === "fork";
            return (
              <g
                key={item.id}
                data-edge-kind={item.edge.kind}
                style={{ opacity: isRelatedToSelected ? 1 : 0.36 }}
              >
                {!isForkEdge && item.reportPath && (
                  <path
                    d={item.reportPath}
                    fill="none"
                    stroke="#10b981"
                    strokeWidth={1.4}
                    strokeDasharray="4 3"
                    markerEnd={`url(#${greenArrowId})`}
                  />
                )}
                <path
                  d={item.delegationPath}
                  fill="none"
                  stroke={isForkEdge ? "#8b5cf6" : "#3b82f6"}
                  strokeWidth={isForkEdge ? 1.7 : 1.8}
                  strokeDasharray={isForkEdge ? "5 3" : undefined}
                  markerEnd={`url(#${isForkEdge ? purpleArrowId : blueArrowId})`}
                />
              </g>
            );
          })}
        </svg>

        {/* Layer 3: Interactive Bot cards */}
        {layout.nodes.map((node) => {
          const { bot } = node;
          const isActive = Boolean(
            activeSessionId && bot.sessions.some((s) => s.sessionId === activeSessionId),
          );
          const isSelected = selectedBotId === bot.botId;
          const isRunning = bot.status === "running" || bot.status === "checkpointing";
          const hasL2Wait = bot.approvalWaitMs >= 1000;
          const l2Seconds = Math.round(bot.approvalWaitMs / 1000);
          const metricVal = getTokenMetricValue(bot.tokens, metric);
          const cacheHitPct =
            bot.tokens.grossInput > 0
              ? Math.round((bot.tokens.cachedInput / bot.tokens.grossInput) * 100)
              : null;
          const hasLive = bot.sessions.some((s) => s.hasLiveUsage);

          return (
            <button
              key={bot.botId}
              type="button"
              className="nous-trace-bot-node"
              data-selected={isSelected ? "true" : "false"}
              data-active={isActive ? "true" : "false"}
              onClick={() => onSelectBot(bot.botId)}
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                height: node.height,
                ["--bot-accent" as string]: node.color,
              }}
              title={`${bot.name} · ${metricLabel} ${formatTokenCompact(metricVal)}${
                cacheHitPct !== null ? ` · 缓存命中 ${cacheHitPct}%` : ""
              }${bot.rolloverCount > 0 ? ` · 滚新 ${bot.rolloverCount} 次` : ""}`}
            >
              {/* Row 1: Color dot + Bot name + rollover badge */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 4,
                  minWidth: 0,
                  width: "100%",
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 999,
                      background: node.color,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    style={{
                      fontSize: "var(--font-size-sm)",
                      fontWeight: 600,
                      color: "var(--text-primary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {bot.name}
                  </span>
                </span>
                {bot.rolloverCount > 0 && (
                  <span
                    className="ui-badge mono"
                    style={{
                      padding: "1px 5px",
                      fontSize: 10,
                      flexShrink: 0,
                    }}
                    title={`同 Bot 上下文滚新 ${bot.rolloverCount} 次（共 ${bot.rolloverCount + 1} 代 Session）`}
                  >
                    {`↻×${bot.rolloverCount}`}
                  </span>
                )}
              </div>

              {/* Row 2: Status pills */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 3,
                  flexWrap: "nowrap",
                  overflow: "hidden",
                  minHeight: 18,
                }}
              >
                {isActive && (
                  <span
                    className="ui-badge ui-badge-accent"
                    style={{ padding: "0 4px", fontSize: 10 }}
                  >
                    当前
                  </span>
                )}
                {isRunning && (
                  <span
                    className="ui-badge ui-badge-accent"
                    style={{ padding: "0 4px", fontSize: 10 }}
                  >
                    ● 运行中
                  </span>
                )}
                {!isRunning && bot.status === "awaiting_approval" && (
                  <span
                    className="ui-badge ui-badge-warn"
                    style={{ padding: "0 4px", fontSize: 10 }}
                  >
                    待审批
                  </span>
                )}
                {!isRunning && bot.status === "interrupted_unknown" && (
                  <span
                    className="ui-badge ui-badge-danger"
                    style={{ padding: "0 4px", fontSize: 10 }}
                  >
                    异常中断
                  </span>
                )}
                {hasL2Wait && (
                  <span
                    className="ui-badge ui-badge-warn mono"
                    style={{ padding: "0 4px", fontSize: 10 }}
                    title={`L2 审批等待累计 ${l2Seconds}s`}
                  >
                    {`L2 ${l2Seconds}s`}
                  </span>
                )}
                {!isActive && !isRunning && !hasL2Wait && bot.status !== "awaiting_approval" && bot.status !== "interrupted_unknown" && (
                  <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                    {`${bot.sessionCount} 会话 · ${bot.stepCount} 步`}
                  </span>
                )}
              </div>

              {/* Row 3: Active metric value + cache hit % */}
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  justifyContent: "space-between",
                  gap: 6,
                  width: "100%",
                  minWidth: 0,
                }}
              >
                <span
                  className="mono"
                  style={{
                    fontSize: "var(--font-size-sm)",
                    fontWeight: 700,
                    color: "var(--text-primary)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  {formatTokenCompact(metricVal)}
                  {hasLive && (
                    <span
                      className="status-dot running"
                      title="实时 step_usage 更新中"
                    />
                  )}
                </span>
                {cacheHitPct !== null && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: "var(--text-muted)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {`${cacheHitPct}% 缓存`}
                  </span>
                )}
              </div>
            </button>
          );
        })}

        {/* Layer 4: Interactive `×N` delegation & `Fork @ T{n}` fork badges */}
        {layout.edges.map((item) => {
          const isOpen = openEdgeId === item.id;
          const isForkEdge = item.edge.kind === "fork";
          const nativeTitle = formatEdgeNativeTooltip(
            item.edge,
            item.fromBotName,
            item.toBotName,
          );
          const badgeText = isForkEdge
            ? formatForkEdgeLabel(item.edge)
            : `×${item.edge.roundCount}`;
          return (
            <button
              key={`badge:${item.id}`}
              type="button"
              className="nous-trace-edge-badge"
              data-edge-kind={item.edge.kind}
              data-open={isOpen ? "true" : "false"}
              style={{
                left: item.badgeX,
                top: item.badgeY,
                ...(isForkEdge
                  ? {
                      borderColor: "#8b5cf6",
                      color: "#7c3aed",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                    }
                  : {}),
              }}
              title={nativeTitle}
              aria-label={
                isForkEdge
                  ? `${item.fromBotName} 分叉 ${badgeText}`
                  : `${item.fromBotName} 委派给 ${item.toBotName} 共 ${item.edge.roundCount} 轮`
              }
              onMouseEnter={() => setHoveredEdgeId(item.id)}
              onMouseLeave={() => setHoveredEdgeId((prev) => (prev === item.id ? null : prev))}
              onClick={(e) => {
                e.stopPropagation();
                setPinnedEdgeId((prev) => (prev === item.id ? null : item.id));
                onSelectBot(item.edge.toBotId);
              }}
            >
              {isForkEdge && <GitFork size={10} style={{ flexShrink: 0 }} />}
              <span>{badgeText}</span>
            </button>
          );
        })}
          </div>
        </div>

        {/* Floating round-detail popover for hovered/clicked `×N` badge */}
        {openEdgeLayout && (
          <div
            className="nous-trace-edge-popover"
            style={{
              left: Math.max(
                8,
                Math.min(
                  openEdgeLayout.badgeX - (containerRef.current?.scrollLeft ?? 0) - 130,
                  Math.max(8, (measuredWidth ?? layout.width) - 304),
                ),
              ),
              top:
                openEdgeLayout.badgeY > layout.height * 0.55
                  ? Math.max(6, openEdgeLayout.badgeY - 130)
                  : Math.min(layout.height - 24, openEdgeLayout.badgeY + 14),
            }}
            onMouseEnter={() => setHoveredEdgeId(openEdgeLayout.id)}
            onMouseLeave={() => setHoveredEdgeId(null)}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                borderBottom: "1px solid var(--border-hairline)",
                paddingBottom: 5,
              }}
            >
              <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                {openEdgeLayout.edge.kind === "fork"
                  ? `${openEdgeLayout.fromBotName} ⑂ ${openEdgeLayout.toBotName} · 分叉 ${openEdgeLayout.edge.roundCount} 次`
                  : `${openEdgeLayout.fromBotName} → ${openEdgeLayout.toBotName} · 共 ${openEdgeLayout.edge.roundCount} 轮${
                      openEdgeLayout.edge.reportCount > 0
                        ? ` · 回传 ${openEdgeLayout.edge.reportCount} 次`
                        : ""
                    }`}
              </span>
              {pinnedEdgeId === openEdgeLayout.id && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 18, width: 18, padding: 0 }}
                  onClick={() => setPinnedEdgeId(null)}
                  aria-label="关闭委派轮次详情"
                >
                  <X size={11} />
                </button>
              )}
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                maxHeight: 164,
                overflowY: "auto",
              }}
            >
              {openEdgeLayout.edge.rounds.length === 0 ? (
                <span style={{ color: "var(--text-muted)" }}>无详细轮次记录</span>
              ) : (
                openEdgeLayout.edge.rounds.map((r) => {
                  const summary =
                    sanitizeSessionTitle(r.title ?? "", 46) || r.sessionId.slice(0, 12);
                  return (
                    <div
                      key={`${r.sessionId}:${r.roundIndex}`}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 6,
                        lineHeight: 1.4,
                      }}
                    >
                      <span
                        className="mono"
                        style={{ color: "var(--text-muted)", flexShrink: 0 }}
                      >
                        {formatRoundClock(r.createdAt)}
                      </span>
                      <span
                        className={`ui-badge ${
                          openEdgeLayout.edge.kind === "fork"
                            ? "ui-badge-accent"
                            : r.isContinuation
                              ? "ui-badge-warn"
                              : "ui-badge-accent"
                        }`}
                        style={{
                          padding: "0 5px",
                          fontSize: 10,
                          flexShrink: 0,
                          ...(openEdgeLayout.edge.kind === "fork"
                            ? {
                                background: "color-mix(in srgb, #8b5cf6 15%, transparent)",
                                color: "#7c3aed",
                              }
                            : {}),
                        }}
                      >
                        {openEdgeLayout.edge.kind === "fork"
                          ? typeof r.forkedAtTurn === "number"
                            ? `Fork @ T${r.forkedAtTurn}`
                            : "Fork"
                          : r.isContinuation
                            ? "续派"
                            : "新建"}
                      </span>
                      <span
                        style={{
                          color: "var(--text-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          display: "-webkit-box",
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: "vertical",
                        }}
                      >
                        {summary}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
