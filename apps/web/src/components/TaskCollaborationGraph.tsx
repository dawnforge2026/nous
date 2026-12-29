import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, GitBranch, GitFork, Globe, Server, X } from "lucide-react";
import type {
  ExternalDelegationRecord,
  ExternalDelegationStatus,
  TaskTraceBot,
  TaskTraceEdge,
  TaskTraceResponse,
  TokenQuadrant,
} from "../lib/api.js";
import {
  formatTokenCompact,
  getTokenMetricValue,
  sanitizeSessionTitle,
  TOKEN_METRIC_LABELS,
  type TokenMetricMode,
} from "../lib/rollover-chains.js";
import {
  extractAggregatedFederatedTopology,
  getBotVizColor,
  getExternalRemoteTrace,
  isExternalRemoteTraceUnavailable,
  makeFederatedGroupKey,
  makeFederatedHopNodeId,
  type AggregatedFederatedTopology,
  type ExternalDelegationWithRemoteTrace,
  type FederatedBotGroup,
  type FederatedRemoteHopBot,
  type FederatedRemoteHopEdge,
  type RemoteSubTrace,
  type RemoteSubTraceBot,
  type RemoteSubTraceEdge,
} from "./TokenFinOpsSankey.js";

export {
  extractAggregatedFederatedTopology,
  getExternalRemoteTrace,
  isExternalRemoteTraceUnavailable,
  makeFederatedGroupKey,
  makeFederatedHopNodeId,
  type AggregatedFederatedTopology,
  type ExternalDelegationWithRemoteTrace,
  type FederatedBotGroup,
  type FederatedRemoteHopBot,
  type FederatedRemoteHopEdge,
  type RemoteSubTrace,
  type RemoteSubTraceBot,
  type RemoteSubTraceEdge,
};

export interface TaskCollaborationGraphProps {
  trace: TaskTraceResponse;
  activeSessionId?: string | null;
  selectedBotId?: string | null;
  selectedExternalDelegationId?: string | null;
  selectedFederatedGroupKey?: string | null;
  metric: TokenMetricMode;
  mode: "compact" | "expanded";
  onSelectBot: (botId: string) => void;
  onSelectExternalDelegation?: (delegationId: string) => void;
  onSelectFederatedGroup?: (groupKey: string) => void;
}

export interface CollaborationDepthLayerLayout {
  depth: number;
  label: string;
  shortLabel: string;
  nodeCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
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

export type CollaborationNodeKind = "local" | "federated" | "federated-hop";

export interface CollaborationBotNodeLayout {
  id: string;
  kind: CollaborationNodeKind;
  depth: number;
  name: string;
  hostId: string;
  machineLabel: string;
  isRemote: boolean;
  targetHubLabel?: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Present for local Hub bots (`kind === "local"`). */
  bot?: TaskTraceBot;
  botIndex: number;
  /** Present for aggregated cross-Hub entry bots (`kind === "federated"`). */
  federatedGroup?: FederatedBotGroup;
  /** Present for synced downstream remote bots (`kind === "federated-hop"`). */
  remoteHop?: FederatedRemoteHopBot;
}

export interface CollaborationEdgeLayout {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  edgeKind: "delegation" | "fork" | "federation";
  isRemote: boolean;
  roundCount: number;
  reportCount: number;
  fromBotName: string;
  toBotName: string;
  delegationPath: string;
  reportPath: string | null;
  badgeX: number;
  badgeY: number;
  /** Underlying `TaskTraceEdge` (real for local edges, synthesized summary for federated/remote edges). */
  edge: TaskTraceEdge;
  /** Present for aggregated cross-Hub federation edges (`local -> federated`). */
  federatedDelegations?: ExternalDelegationWithRemoteTrace[];
  targetHubLabel?: string;
}

export interface CollaborationGraphLayout {
  mode: "compact" | "expanded";
  width: number;
  height: number;
  layers: CollaborationDepthLayerLayout[];
  /** Retained empty array for legacy structural compatibility; host affinity now lives on each node pill. */
  hosts: CollaborationHostBoxLayout[];
  nodes: CollaborationBotNodeLayout[];
  edges: CollaborationEdgeLayout[];
  federatedGroups: FederatedBotGroup[];
}

/**
 * Strictly validates an `http://` or `https://` URL without embedded userinfo
 * credentials (`user:pass@`) before rendering an external UI jump link.
 */
export function isSafeExternalHttpUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a safe jump URL for the "打开远端会话" button.
 */
export function resolveRemoteSessionOpenUrl(
  delegation: Pick<ExternalDelegationRecord, "remoteHubUrl" | "remoteSessionId">,
): string | null {
  const raw = delegation.remoteHubUrl?.trim();
  if (!raw || !isSafeExternalHttpUrl(raw)) return null;
  try {
    const parsed = new URL(raw);
    const sid = delegation.remoteSessionId.trim();
    if (sid && !parsed.hash && !parsed.search && (parsed.pathname === "/" || parsed.pathname === "")) {
      return `${parsed.origin}/#/session/${encodeURIComponent(sid)}`;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getExternalDelegationStatusMeta(status: ExternalDelegationStatus): {
  label: string;
  badgeClass: string;
  dotColor: string;
} {
  switch (status) {
    case "running":
      return { label: "运行中", badgeClass: "ui-badge-accent", dotColor: "#3b82f6" };
    case "completed":
      return { label: "已完成", badgeClass: "ui-badge-ok", dotColor: "#10b981" };
    case "failed":
      return { label: "失败", badgeClass: "ui-badge-danger", dotColor: "#ef4444" };
    case "cancelled":
      return { label: "已取消", badgeClass: "", dotColor: "#64748b" };
    case "pending":
    default:
      return { label: "等待中", badgeClass: "", dotColor: "#94a3b8" };
  }
}

export function formatExternalPrChipLabel(prUrl: string): string {
  const match = /\/pull\/(\d+)/i.exec(prUrl) ?? /\/merge_requests\/(\d+)/i.exec(prUrl);
  return match?.[1] ? `PR #${match[1]}` : "PR";
}

/**
 * Retained helper for compatibility with legacy callers estimating pill widths.
 */
export function estimateHostHeaderPillRight(host: CollaborationHostBoxLayout): number {
  let textPx = 0;
  for (const ch of host.label) {
    textPx += ch.charCodeAt(0) > 0x2e7f ? 11.5 : 7.0;
  }
  const pillWidth = Math.min(Math.max(48, host.width - 16), Math.ceil(textPx + 34));
  return host.x + 8 + pillWidth;
}

function evalCubicBezier(p0: number, p1: number, p2: number, p3: number, t: number): number {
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

function formatEdgeNativeTooltip(item: CollaborationEdgeLayout): string {
  if (item.edgeKind === "federation") {
    const header = `${item.fromBotName} ⇢ ${item.toBotName} (${item.targetHubLabel ?? "External Hub"}) · 跨 Hub 委派共 ${item.roundCount} 轮`;
    const list = item.federatedDelegations ?? [];
    if (list.length === 0) return header;
    const lines = list.slice(0, 8).map((d, idx) => {
      const st = getExternalDelegationStatusMeta(d.status).label;
      return `#${idx + 1} [${st}] ${sanitizeSessionTitle(d.title, 44) || d.remoteSessionId.slice(0, 12)}`;
    });
    if (list.length > 8) lines.push(`… 共 ${list.length} 轮`);
    return [header, ...lines].join("\n");
  }
  if (item.edgeKind === "fork") {
    const header = `${item.fromBotName} ⑂ ${item.toBotName} · 无损分叉共 ${item.roundCount} 次`;
    const rounds = item.edge?.rounds ?? [];
    if (rounds.length === 0) return header;
    const lines = rounds.map((r) => {
      const turnLabel = typeof r.forkedAtTurn === "number" ? `Fork @ T${r.forkedAtTurn}` : "Fork";
      const summary = sanitizeSessionTitle(r.title ?? "", 44) || r.sessionId.slice(0, 12);
      return `#${r.roundIndex} [${formatRoundClock(r.createdAt)}] ${turnLabel} · ${summary}`;
    });
    return [header, ...lines].join("\n");
  }
  const scopePrefix = item.isRemote ? "[远端] " : "";
  const header = `${scopePrefix}${item.fromBotName} → ${item.toBotName} · 委派共 ${item.roundCount} 轮${
    item.reportCount > 0 ? ` · 回传 ${item.reportCount} 次` : ""
  }`;
  const rounds = item.edge?.rounds ?? [];
  if (rounds.length === 0) return header;
  const lines = rounds.map((r) => {
    const kindLabel = r.isContinuation ? "续派" : "新建";
    const summary = sanitizeSessionTitle(r.title ?? "", 44) || r.sessionId.slice(0, 12);
    return `#${r.roundIndex} [${formatRoundClock(r.createdAt)}] ${kindLabel} · ${summary}`;
  });
  return [header, ...lines].join("\n");
}

function formatDepthLayerLabels(depth: number): { label: string; shortLabel: string } {
  if (depth === 0) return { label: "L0 根发起", shortLabel: "L0" };
  return { label: `L${depth} · ${depth}跳`, shortLabel: `L${depth}` };
}

export const COLLAB_EXPANDED_MIN_WIDTH = 520;
export const COLLAB_EXPANDED_MIN_LAYER_GAP_X = 76;
export const COLLAB_EXPANDED_LAYER_GAP_X = 84;
export const COLLAB_COMPACT_LAYER_GAP_Y = 54;

/**
 * Computes viewport-clamped `position: fixed` coordinates for the floating edge round-detail
 * popover so it never clips on compact 1-row graphs or scrolls out of sync with horizontal overflow.
 */
export function computeClampedEdgePopoverPosition(params: {
  anchorRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  viewportWidth: number;
  viewportHeight: number;
  popoverWidth?: number;
  popoverHeight?: number;
  margin?: number;
}): { left: number; top: number } {
  const margin = params.margin ?? 8;
  const popW = Math.min(params.popoverWidth ?? 300, Math.max(160, params.viewportWidth - margin * 2));
  const popH = Math.min(params.popoverHeight ?? 210, Math.max(100, params.viewportHeight - margin * 2));
  const anchorCenterX = params.anchorRect.left + params.anchorRect.width / 2;
  const maxLeft = Math.max(margin, params.viewportWidth - popW - margin);
  const left = Math.round(Math.max(margin, Math.min(anchorCenterX - popW / 2, maxLeft)));

  const spaceBelow = params.viewportHeight - params.anchorRect.bottom - margin;
  const spaceAbove = params.anchorRect.top - margin;
  const rawTop =
    spaceBelow >= popH + 8 || spaceBelow >= spaceAbove
      ? params.anchorRect.bottom + 8
      : params.anchorRect.top - popH - 8;
  const maxTop = Math.max(margin, params.viewportHeight - popH - margin);
  const top = Math.round(Math.max(margin, Math.min(rawTop, maxTop)));
  return { left, top };
}

interface RawGraphNode {
  id: string;
  kind: CollaborationNodeKind;
  name: string;
  hostId: string;
  machineLabel: string;
  isRemote: boolean;
  targetHubLabel?: string;
  bot?: TaskTraceBot;
  botIndex: number;
  federatedGroup?: FederatedBotGroup;
  remoteHop?: FederatedRemoteHopBot;
}

interface RawGraphEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  edgeKind: "delegation" | "fork" | "federation";
  isRemote: boolean;
  roundCount: number;
  reportCount: number;
  edge?: TaskTraceEdge;
  federatedDelegations?: ExternalDelegationWithRemoteTrace[];
  targetHubLabel?: string;
}

/**
 * Pure deterministic Flow-First Layered DAG layout engine:
 * - Assigns shortest topological hop-depth (`L0 Root -> L1 Hop 1 -> L2 Hop 2 -> ...`) across
 *   local bots, aggregated cross-Hub Bot nodes, and synced remote sub-trace downstream hops.
 * - `expanded`: arranges depth layers left-to-right with `>= 84px` (`>= 76px`) horizontal channel.
 * - `compact`: arranges depth tiers top-to-bottom with `>= 54px` (`>= 48px`) vertical channel and
 *   strict zero horizontal overflow inside narrow `< 520px` drawers.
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

  const defaultWidth = effectiveMode === "compact" ? 360 : 680;
  const minWidth = effectiveMode === "compact" ? 280 : COLLAB_EXPANDED_MIN_WIDTH;
  const baseWidth = Math.max(minWidth, Math.round(containerWidth ?? defaultWidth));

  const fedTopology = extractAggregatedFederatedTopology(trace);
  if (trace.bots.length === 0 && fedTopology.groups.length === 0) {
    return {
      mode: effectiveMode,
      width: baseWidth,
      height: 88,
      layers: [],
      hosts: [],
      nodes: [],
      edges: [],
      federatedGroups: [],
    };
  }

  // 1. Collect all graph nodes (local + aggregated federated entry + remote downstream hops)
  const rawNodes: RawGraphNode[] = [];
  const rawNodeById = new Map<string, RawGraphNode>();

  let colorCounter = 0;
  trace.bots.forEach((bot) => {
    const idx = colorCounter++;
    const hostId = bot.nodeId?.trim() || "local";
    const node: RawGraphNode = {
      id: bot.botId,
      kind: "local",
      name: bot.name,
      hostId,
      machineLabel: bot.nodeName?.trim() || hostId,
      isRemote: false,
      bot,
      botIndex: idx,
    };
    rawNodes.push(node);
    rawNodeById.set(node.id, node);
  });

  fedTopology.groups.forEach((group) => {
    const idx = colorCounter++;
    const node: RawGraphNode = {
      id: group.groupKey,
      kind: "federated",
      name: group.targetBotName,
      hostId: `hub:${group.targetHubLabel}`,
      machineLabel: group.nodeName
        ? `${group.targetHubLabel} · ${group.nodeName}`
        : group.targetHubLabel,
      isRemote: true,
      targetHubLabel: group.targetHubLabel,
      botIndex: idx,
      federatedGroup: group,
    };
    rawNodes.push(node);
    rawNodeById.set(node.id, node);
  });

  fedTopology.remoteHops.forEach((hop) => {
    const idx = colorCounter++;
    const node: RawGraphNode = {
      id: hop.nodeId,
      kind: "federated-hop",
      name: hop.name,
      hostId: `hub:${hop.targetHubLabel}`,
      machineLabel: hop.nodeName
        ? `${hop.targetHubLabel} · ${hop.nodeName}`
        : hop.targetHubLabel,
      isRemote: true,
      targetHubLabel: hop.targetHubLabel,
      botIndex: idx,
      remoteHop: hop,
    };
    rawNodes.push(node);
    rawNodeById.set(node.id, node);
  });

  // 2. Collect all directed edges
  const rawEdges: RawGraphEdge[] = [];
  trace.edges.forEach((edge, idx) => {
    if (!rawNodeById.has(edge.fromBotId) || !rawNodeById.has(edge.toBotId)) return;
    rawEdges.push({
      id: `edge:${edge.fromBotId}->${edge.toBotId}:${idx}`,
      fromNodeId: edge.fromBotId,
      toNodeId: edge.toBotId,
      edgeKind: edge.kind,
      isRemote: false,
      roundCount: edge.roundCount,
      reportCount: edge.reportCount,
      edge,
    });
  });

  fedTopology.groups.forEach((group) => {
    group.parentBotCounts.forEach((pc, idx) => {
      if (!rawNodeById.has(pc.parentBotId) || !rawNodeById.has(group.groupKey)) return;
      rawEdges.push({
        id: `fed-edge:${pc.parentBotId}->${group.groupKey}:${idx}`,
        fromNodeId: pc.parentBotId,
        toNodeId: group.groupKey,
        edgeKind: "federation",
        isRemote: true,
        roundCount: pc.count,
        reportCount: 0,
        federatedDelegations: pc.delegations,
        targetHubLabel: group.targetHubLabel,
      });
    });
  });

  fedTopology.remoteEdges.forEach((re, idx) => {
    if (!rawNodeById.has(re.fromNodeId) || !rawNodeById.has(re.toNodeId)) return;
    rawEdges.push({
      id: `remote-edge:${re.fromNodeId}->${re.toNodeId}:${idx}`,
      fromNodeId: re.fromNodeId,
      toNodeId: re.toNodeId,
      edgeKind: re.kind,
      isRemote: true,
      roundCount: re.roundCount,
      reportCount: re.reportCount,
      targetHubLabel: re.targetHubLabel,
    });
  });

  // 3. Compute shortest topological hop-depth from root via BFS (handles cycles & multi-hop chains)
  const adjacency = new Map<string, string[]>();
  const incomingCount = new Map<string, number>();
  for (const n of rawNodes) {
    adjacency.set(n.id, []);
    incomingCount.set(n.id, 0);
  }
  for (const e of rawEdges) {
    if (e.fromNodeId === e.toNodeId) continue;
    const list = adjacency.get(e.fromNodeId);
    if (list && !list.includes(e.toNodeId)) {
      list.push(e.toNodeId);
      incomingCount.set(e.toNodeId, (incomingCount.get(e.toNodeId) ?? 0) + 1);
    }
  }

  const rootLocalBot =
    trace.bots.find((b) => b.sessions.some((s) => s.sessionId === trace.rootSessionId)) ??
    trace.bots[0];
  const rootId = rootLocalBot?.botId ?? rawNodes[0]!.id;

  const depthByNodeId = new Map<string, number>();
  const bfsQueue: string[] = [rootId];
  depthByNodeId.set(rootId, 0);

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    const curDepth = depthByNodeId.get(cur) ?? 0;
    for (const next of adjacency.get(cur) ?? []) {
      if (!depthByNodeId.has(next)) {
        depthByNodeId.set(next, curDepth + 1);
        bfsQueue.push(next);
      }
    }
  }

  // Assign deterministic fallback depths for any disconnected nodes
  for (const n of rawNodes) {
    if (depthByNodeId.has(n.id)) continue;
    if (n.kind === "federated") {
      depthByNodeId.set(n.id, trace.bots.length > 0 ? 1 : 0);
    } else if (n.kind === "federated-hop") {
      const parentDepth = n.remoteHop ? (depthByNodeId.get(n.remoteHop.groupKey) ?? 1) : 1;
      depthByNodeId.set(n.id, parentDepth + 1);
    } else {
      depthByNodeId.set(n.id, (incomingCount.get(n.id) ?? 0) === 0 ? 0 : 1);
    }
    // Propagate from fallback seeds
    const subQueue = [n.id];
    while (subQueue.length > 0) {
      const cur = subQueue.shift()!;
      const cd = depthByNodeId.get(cur) ?? 0;
      for (const next of adjacency.get(cur) ?? []) {
        if (!depthByNodeId.has(next)) {
          depthByNodeId.set(next, cd + 1);
          subQueue.push(next);
        }
      }
    }
  }

  // Group nodes into depth layers preserving deterministic order
  const maxDepth = Math.max(0, ...depthByNodeId.values());
  const layerBuckets: RawGraphNode[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const n of rawNodes) {
    const d = depthByNodeId.get(n.id) ?? 0;
    layerBuckets[d]!.push(n);
  }
  const nonEmptyLayers: Array<{ depth: number; items: RawGraphNode[] }> = [];
  layerBuckets.forEach((items, depth) => {
    if (items.length > 0) {
      nonEmptyLayers.push({ depth, items });
    }
  });

  // 4. Compute geometric coordinates
  const layers: CollaborationDepthLayerLayout[] = [];
  const nodes: CollaborationBotNodeLayout[] = [];
  let layoutWidth = baseWidth;
  let layoutHeight = 120;

  if (effectiveMode === "expanded") {
    const layerCount = nonEmptyLayers.length;
    const outerPadX = baseWidth < 680 ? 6 : 12;
    const outerPadTop = 8;
    const outerPadBottom = 14;
    const headerH = 26;
    const cardH = 92;
    const cardGapY = 24;
    // Scale layerGapX smoothly between 76px (at 520px) and 84px (at >= 720px) so 3-hop DAGs fit
    // 100% unclipped inside standard 536px..673px 2-column panes while strictly keeping >= 76px gap.
    const layerGapX =
      layerCount <= 1
        ? 0
        : baseWidth >= 720
          ? COLLAB_EXPANDED_LAYER_GAP_X
          : Math.max(
              COLLAB_EXPANDED_MIN_LAYER_GAP_X,
              Math.min(
                COLLAB_EXPANDED_LAYER_GAP_X,
                Math.floor(
                  COLLAB_EXPANDED_MIN_LAYER_GAP_X +
                    ((baseWidth - COLLAB_EXPANDED_MIN_WIDTH) /
                      (720 - COLLAB_EXPANDED_MIN_WIDTH)) *
                      (COLLAB_EXPANDED_LAYER_GAP_X - COLLAB_EXPANDED_MIN_LAYER_GAP_X),
                ),
              ),
            );

    const availForCards = baseWidth - outerPadX * 2 - Math.max(0, layerCount - 1) * layerGapX;
    const minCardW = 116;
    const maxCardW = layerCount === 1 ? 256 : 224;
    const naturalCardW = layerCount > 0 ? Math.floor(availForCards / layerCount) : minCardW;
    const cardW = Math.max(minCardW, Math.min(maxCardW, naturalCardW));

    const totalContentW =
      layerCount * cardW + Math.max(0, layerCount - 1) * layerGapX + outerPadX * 2;
    layoutWidth = Math.max(baseWidth, totalContentW);
    const startX =
      layoutWidth > totalContentW
        ? Math.round((layoutWidth - (totalContentW - outerPadX * 2)) / 2)
        : outerPadX;

    const maxNodesInAnyLayer = Math.max(...nonEmptyLayers.map((l) => l.items.length), 1);
    const maxStackH =
      maxNodesInAnyLayer * cardH + Math.max(0, maxNodesInAnyLayer - 1) * cardGapY;
    layoutHeight = Math.max(146, outerPadTop + headerH + maxStackH + outerPadBottom);

    nonEmptyLayers.forEach((layer, colIdx) => {
      const colX = startX + colIdx * (cardW + layerGapX);
      const stackH = layer.items.length * cardH + Math.max(0, layer.items.length - 1) * cardGapY;
      const colStartY = outerPadTop + headerH + Math.round((maxStackH - stackH) / 2);
      const { label, shortLabel } = formatDepthLayerLabels(layer.depth);

      layers.push({
        depth: layer.depth,
        label,
        shortLabel,
        nodeCount: layer.items.length,
        x: colX,
        y: outerPadTop,
        width: cardW,
        height: headerH + maxStackH,
      });

      layer.items.forEach((rn, rowIdx) => {
        nodes.push({
          id: rn.id,
          kind: rn.kind,
          depth: layer.depth,
          name: rn.name,
          hostId: rn.hostId,
          machineLabel: rn.machineLabel,
          isRemote: rn.isRemote,
          ...(rn.targetHubLabel ? { targetHubLabel: rn.targetHubLabel } : {}),
          color: getBotVizColor(rn.botIndex),
          x: colX,
          y: colStartY + rowIdx * (cardH + cardGapY),
          width: cardW,
          height: cardH,
          ...(rn.bot ? { bot: rn.bot } : {}),
          botIndex: rn.botIndex,
          ...(rn.federatedGroup ? { federatedGroup: rn.federatedGroup } : {}),
          ...(rn.remoteHop ? { remoteHop: rn.remoteHop } : {}),
        });
      });
    });
  } else {
    // Compact mode: top-to-bottom depth tiers with >= 54px vertical channel & strict zero horizontal overflow
    const outerPadX = 6;
    const outerPadTop = 6;
    const outerPadBottom = 10;
    const tierHeaderH = 22;
    const tierGapY = COLLAB_COMPACT_LAYER_GAP_Y; // 54px (>= 48px guaranteed)
    const cardH = 88;
    const cardGapX = 10;
    const cardGapY = 14;
    const innerW = Math.max(240, baseWidth - outerPadX * 2);

    let cursorY = outerPadTop;
    nonEmptyLayers.forEach((layer) => {
      const count = layer.items.length;
      const cols = count === 1 ? 1 : innerW >= 290 ? 2 : 1;
      const rows = Math.ceil(count / cols);
      const cardW =
        cols === 1
          ? Math.min(264, innerW)
          : Math.max(126, Math.floor((innerW - cardGapX * (cols - 1)) / cols));
      const tierBodyH = rows * cardH + Math.max(0, rows - 1) * cardGapY;
      const tierH = tierHeaderH + tierBodyH;
      const { label, shortLabel } = formatDepthLayerLabels(layer.depth);

      layers.push({
        depth: layer.depth,
        label,
        shortLabel,
        nodeCount: count,
        x: outerPadX,
        y: cursorY,
        width: innerW,
        height: tierH,
      });

      layer.items.forEach((rn, idx) => {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const rowItemCount = Math.min(cols, count - row * cols);
        const rowTotalW = rowItemCount * cardW + Math.max(0, rowItemCount - 1) * cardGapX;
        const rowStartX = outerPadX + Math.round((innerW - rowTotalW) / 2);

        nodes.push({
          id: rn.id,
          kind: rn.kind,
          depth: layer.depth,
          name: rn.name,
          hostId: rn.hostId,
          machineLabel: rn.machineLabel,
          isRemote: rn.isRemote,
          ...(rn.targetHubLabel ? { targetHubLabel: rn.targetHubLabel } : {}),
          color: getBotVizColor(rn.botIndex),
          x: rowStartX + col * (cardW + cardGapX),
          y: cursorY + tierHeaderH + row * (cardH + cardGapY),
          width: cardW,
          height: cardH,
          ...(rn.bot ? { bot: rn.bot } : {}),
          botIndex: rn.botIndex,
          ...(rn.federatedGroup ? { federatedGroup: rn.federatedGroup } : {}),
          ...(rn.remoteHop ? { remoteHop: rn.remoteHop } : {}),
        });
      });

      cursorY += tierH + tierGapY;
    });

    layoutWidth = baseWidth;
    layoutHeight = Math.max(112, cursorY - tierGapY + outerPadBottom);
  }

  // 5. Compute smooth Bezier edges & non-colliding badges
  const edges = computeLayeredEdgeLayouts(rawEdges, nodes, effectiveMode, layoutHeight);

  // Expand canvas bounds to accommodate skip-layer arcs and rightmost-column self-loops
  let maxArcY = layoutHeight;
  let maxArcX = layoutWidth;
  for (const e of edges) {
    if (e.badgeY + 18 > maxArcY) maxArcY = Math.ceil(e.badgeY + 18);
    if (e.fromNodeId === e.toNodeId && e.badgeX + 28 > maxArcX) {
      maxArcX = Math.ceil(e.badgeX + 28);
    }
  }
  layoutWidth = Math.max(layoutWidth, maxArcX);
  layoutHeight = Math.max(layoutHeight, maxArcY);

  return {
    mode: effectiveMode,
    width: layoutWidth,
    height: layoutHeight,
    layers,
    hosts: [],
    nodes,
    edges,
    federatedGroups: fedTopology.groups,
  };
}

function pointInsideRectWithPad(
  px: number,
  py: number,
  node: CollaborationBotNodeLayout,
  padX: number,
  padY: number,
): boolean {
  return (
    px >= node.x - padX &&
    px <= node.x + node.width + padX &&
    py >= node.y - padY &&
    py <= node.y + node.height + padY
  );
}

function computeLayeredEdgeLayouts(
  rawEdges: readonly RawGraphEdge[],
  nodes: readonly CollaborationBotNodeLayout[],
  mode: "compact" | "expanded",
  canvasHeight: number,
): CollaborationEdgeLayout[] {
  const nodeById = new Map<string, CollaborationBotNodeLayout>();
  for (const n of nodes) {
    nodeById.set(n.id, n);
  }

  const pairSet = new Set<string>();
  for (const e of rawEdges) {
    pairSet.add(`${e.fromNodeId}->${e.toNodeId}`);
  }

  const layouts: CollaborationEdgeLayout[] = [];

  for (const raw of rawEdges) {
    const from = nodeById.get(raw.fromNodeId);
    const to = nodeById.get(raw.toNodeId);
    if (!from || !to) continue;

    const resolvedEdge: TaskTraceEdge = raw.edge ?? {
      fromBotId: raw.fromNodeId,
      toBotId: raw.toNodeId,
      kind: raw.edgeKind === "fork" ? "fork" : "delegation",
      roundCount: raw.roundCount,
      reportCount: raw.reportCount,
      rounds: [],
    };

    const hasReport = raw.reportCount > 0 && raw.edgeKind !== "fork" && raw.edgeKind !== "federation";
    const hasReverse =
      raw.fromNodeId !== raw.toNodeId && pairSet.has(`${raw.toNodeId}->${raw.fromNodeId}`);

    // Self-loop
    if (raw.fromNodeId === raw.toNodeId) {
      const rx = from.x + from.width;
      const y1 = from.y + 20;
      const y2 = from.y + from.height - 20;
      const cx = rx + 28;
      const delegationPath = `M ${rx.toFixed(1)} ${y1.toFixed(1)} C ${cx.toFixed(1)} ${(y1 - 8).toFixed(1)}, ${cx.toFixed(1)} ${(y2 + 8).toFixed(1)}, ${rx.toFixed(1)} ${y2.toFixed(1)}`;
      layouts.push({
        id: raw.id,
        fromNodeId: raw.fromNodeId,
        toNodeId: raw.toNodeId,
        edgeKind: raw.edgeKind,
        isRemote: raw.isRemote,
        roundCount: raw.roundCount,
        reportCount: raw.reportCount,
        fromBotName: from.name,
        toBotName: to.name,
        delegationPath,
        reportPath: null,
        badgeX: rx + 20,
        badgeY: (y1 + y2) / 2,
        edge: resolvedEdge,
        ...(raw.federatedDelegations ? { federatedDelegations: raw.federatedDelegations } : {}),
        ...(raw.targetHubLabel ? { targetHubLabel: raw.targetHubLabel } : {}),
      });
      continue;
    }

    const fromCx = from.x + from.width / 2;
    const fromCy = from.y + from.height / 2;
    const toCx = to.x + to.width / 2;
    const toCy = to.y + to.height / 2;
    const depthDiff = to.depth - from.depth;

    if (mode === "expanded") {
      // Same-depth vertical sibling edge
      if (depthDiff === 0) {
        const goingDown = toCy >= fromCy;
        const y1 = goingDown ? from.y + from.height : from.y;
        const y2 = goingDown ? to.y : to.y + to.height;
        const x1 = fromCx - (hasReport ? 7 : 0);
        const x2 = toCx - (hasReport ? 7 : 0);
        const midY = (y1 + y2) / 2;
        const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        const reportPath = hasReport
          ? `M ${(toCx + 8).toFixed(1)} ${y2.toFixed(1)} C ${(toCx + 8).toFixed(1)} ${midY.toFixed(1)}, ${(fromCx + 8).toFixed(1)} ${midY.toFixed(1)}, ${(fromCx + 8).toFixed(1)} ${y1.toFixed(1)}`
          : null;
        layouts.push({
          id: raw.id,
          fromNodeId: raw.fromNodeId,
          toNodeId: raw.toNodeId,
          edgeKind: raw.edgeKind,
          isRemote: raw.isRemote,
          roundCount: raw.roundCount,
          reportCount: raw.reportCount,
          fromBotName: from.name,
          toBotName: to.name,
          delegationPath,
          reportPath,
          badgeX: (x1 + x2) / 2,
          badgeY: midY,
          edge: resolvedEdge,
          ...(raw.federatedDelegations ? { federatedDelegations: raw.federatedDelegations } : {}),
          ...(raw.targetHubLabel ? { targetHubLabel: raw.targetHubLabel } : {}),
        });
        continue;
      }

      const goingRight = toCx >= fromCx;
      const x1 = goingRight ? from.x + from.width : from.x;
      const x2 = goingRight ? to.x : to.x + to.width;
      const laneShift = hasReverse ? (goingRight ? -11 : 11) : hasReport ? -6 : 0;
      const y1 = fromCy + laneShift;
      const y2 = toCy + laneShift;
      const midX = (x1 + x2) / 2;

      // Check whether a skip-layer edge (|depthDiff| > 1) crosses an intermediate card
      const isSkipLayer = Math.abs(depthDiff) > 1;
      const minX = Math.min(x1, x2);
      const maxX = Math.max(x1, x2);
      const blockedByIntermediate =
        isSkipLayer &&
        nodes.some(
          (n) =>
            n.id !== from.id &&
            n.id !== to.id &&
            n.x + n.width > minX + 4 &&
            n.x < maxX - 4 &&
            Math.min(y1, y2) <= n.y + n.height + 10 &&
            Math.max(y1, y2) >= n.y - 10,
        );

      let c1x = midX;
      let c2x = midX;
      let c1y = y1;
      let c2y = y2;

      if (blockedByIntermediate) {
        const bowY = Math.max(canvasHeight - 6, Math.max(y1, y2) + 64);
        c1x = x1 + (x2 - x1) * 0.28;
        c2x = x1 + (x2 - x1) * 0.72;
        c1y = bowY;
        c2y = bowY;
      }

      const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const badgeX = evalCubicBezier(x1, c1x, c2x, x2, 0.5);
      const badgeY = evalCubicBezier(y1, c1y, c2y, y2, 0.5);

      let reportPath: string | null = null;
      if (hasReport) {
        const ryShift = hasReverse ? (goingRight ? 12 : -12) : 9;
        const ry1 = toCy + ryShift;
        const ry2 = fromCy + ryShift;
        const rc1y = blockedByIntermediate ? c2y + 12 : ry1;
        const rc2y = blockedByIntermediate ? c1y + 12 : ry2;
        reportPath = `M ${x2.toFixed(1)} ${ry1.toFixed(1)} C ${c2x.toFixed(1)} ${rc1y.toFixed(1)}, ${c1x.toFixed(1)} ${rc2y.toFixed(1)}, ${x1.toFixed(1)} ${ry2.toFixed(1)}`;
      }

      layouts.push({
        id: raw.id,
        fromNodeId: raw.fromNodeId,
        toNodeId: raw.toNodeId,
        edgeKind: raw.edgeKind,
        isRemote: raw.isRemote,
        roundCount: raw.roundCount,
        reportCount: raw.reportCount,
        fromBotName: from.name,
        toBotName: to.name,
        delegationPath,
        reportPath,
        badgeX,
        badgeY,
        edge: resolvedEdge,
        ...(raw.federatedDelegations ? { federatedDelegations: raw.federatedDelegations } : {}),
        ...(raw.targetHubLabel ? { targetHubLabel: raw.targetHubLabel } : {}),
      });
    } else {
      // Compact mode: top-to-bottom depth tiers
      if (depthDiff === 0 && Math.abs(toCy - fromCy) < 16) {
        // Same-row side-by-side sibling edge
        const goingRight = toCx >= fromCx;
        const x1 = goingRight ? from.x + from.width : from.x;
        const x2 = goingRight ? to.x : to.x + to.width;
        const y1 = fromCy - (hasReport ? 5 : 0);
        const y2 = toCy - (hasReport ? 5 : 0);
        const midX = (x1 + x2) / 2;
        const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${midX.toFixed(1)} ${(y1 - 16).toFixed(1)}, ${midX.toFixed(1)} ${(y2 - 16).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        const reportPath = hasReport
          ? `M ${x2.toFixed(1)} ${(toCy + 7).toFixed(1)} C ${midX.toFixed(1)} ${(toCy + 20).toFixed(1)}, ${midX.toFixed(1)} ${(fromCy + 20).toFixed(1)}, ${x1.toFixed(1)} ${(fromCy + 7).toFixed(1)}`
          : null;
        layouts.push({
          id: raw.id,
          fromNodeId: raw.fromNodeId,
          toNodeId: raw.toNodeId,
          edgeKind: raw.edgeKind,
          isRemote: raw.isRemote,
          roundCount: raw.roundCount,
          reportCount: raw.reportCount,
          fromBotName: from.name,
          toBotName: to.name,
          delegationPath,
          reportPath,
          badgeX: midX,
          badgeY: evalCubicBezier(y1, y1 - 16, y2 - 16, y2, 0.5),
          edge: resolvedEdge,
          ...(raw.federatedDelegations ? { federatedDelegations: raw.federatedDelegations } : {}),
          ...(raw.targetHubLabel ? { targetHubLabel: raw.targetHubLabel } : {}),
        });
        continue;
      }

      const goingDown = toCy >= fromCy;
      const y1 = goingDown ? from.y + from.height : from.y;
      const y2 = goingDown ? to.y : to.y + to.height;
      const xShift = hasReverse ? (goingDown ? -12 : 12) : hasReport ? -7 : 0;
      const x1 = fromCx + xShift;
      const x2 = toCx + xShift;
      const midY = (y1 + y2) / 2;
      const delegationPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const badgeX = evalCubicBezier(x1, x1, x2, x2, 0.5);
      const badgeY = evalCubicBezier(y1, midY, midY, y2, 0.5);

      let reportPath: string | null = null;
      if (hasReport) {
        const rxShift = hasReverse ? (goingDown ? 12 : -12) : 8;
        const rx1 = toCx + rxShift;
        const rx2 = fromCx + rxShift;
        reportPath = `M ${rx1.toFixed(1)} ${y2.toFixed(1)} C ${rx1.toFixed(1)} ${midY.toFixed(1)}, ${rx2.toFixed(1)} ${midY.toFixed(1)}, ${rx2.toFixed(1)} ${y1.toFixed(1)}`;
      }

      layouts.push({
        id: raw.id,
        fromNodeId: raw.fromNodeId,
        toNodeId: raw.toNodeId,
        edgeKind: raw.edgeKind,
        isRemote: raw.isRemote,
        roundCount: raw.roundCount,
        reportCount: raw.reportCount,
        fromBotName: from.name,
        toBotName: to.name,
        delegationPath,
        reportPath,
        badgeX,
        badgeY,
        edge: resolvedEdge,
        ...(raw.federatedDelegations ? { federatedDelegations: raw.federatedDelegations } : {}),
        ...(raw.targetHubLabel ? { targetHubLabel: raw.targetHubLabel } : {}),
      });
    }
  }

  // De-collision pass so adjacent `×N` badges never overlap each other or any card
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < layouts.length; i++) {
      for (let j = i + 1; j < layouts.length; j++) {
        const a = layouts[i]!;
        const b = layouts[j]!;
        if (Math.abs(a.badgeX - b.badgeX) < 36 && Math.abs(a.badgeY - b.badgeY) < 22) {
          a.badgeY -= 11;
          b.badgeY += 11;
        }
      }
      // Keep badge outside any node card rectangle
      const item = layouts[i]!;
      for (const n of nodes) {
        if (pointInsideRectWithPad(item.badgeX, item.badgeY, n, 14, 10)) {
          const aboveDist = Math.abs(item.badgeY - (n.y - 12));
          const belowDist = Math.abs(item.badgeY - (n.y + n.height + 12));
          item.badgeY = aboveDist <= belowDist ? n.y - 12 : n.y + n.height + 12;
        }
      }
    }
  }

  return layouts;
}

/**
 * Computes the causal path set (all ancestors + self + all descendants) for a focused node
 * so hovering or selecting any hop in `1 -> 2 -> 3` cleanly spotlights the causal chain.
 */
function computeCausalPathHighlight(
  focusNodeId: string | null,
  edges: readonly CollaborationEdgeLayout[],
): { nodeIds: Set<string>; edgeIds: Set<string> } | null {
  if (!focusNodeId) return null;
  const nodeIds = new Set<string>([focusNodeId]);
  const edgeIds = new Set<string>();

  // Walk upstream (ancestors)
  const upQueue = [focusNodeId];
  const upVisited = new Set<string>([focusNodeId]);
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    for (const e of edges) {
      if (e.toNodeId === cur) {
        edgeIds.add(e.id);
        nodeIds.add(e.fromNodeId);
        if (!upVisited.has(e.fromNodeId)) {
          upVisited.add(e.fromNodeId);
          upQueue.push(e.fromNodeId);
        }
      }
    }
  }

  // Walk downstream (descendants)
  const downQueue = [focusNodeId];
  const downVisited = new Set<string>([focusNodeId]);
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    for (const e of edges) {
      if (e.fromNodeId === cur) {
        edgeIds.add(e.id);
        nodeIds.add(e.toNodeId);
        if (!downVisited.has(e.toNodeId)) {
          downVisited.add(e.toNodeId);
          downQueue.push(e.toNodeId);
        }
      }
    }
  }

  return { nodeIds, edgeIds };
}

export function TaskCollaborationGraph({
  trace,
  activeSessionId,
  selectedBotId,
  selectedExternalDelegationId,
  selectedFederatedGroupKey,
  metric,
  mode,
  onSelectBot,
  onSelectExternalDelegation,
  onSelectFederatedGroup,
}: TaskCollaborationGraphProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const blueArrowId = `nous-arrow-blue-${uid}`;
  const greenArrowId = `nous-arrow-green-${uid}`;
  const purpleArrowId = `nous-arrow-purple-${uid}`;
  const amberArrowId = `nous-arrow-amber-${uid}`;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const badgeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [measuredWidth, setMeasuredWidth] = useState<number | undefined>(undefined);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [pinnedEdgeId, setPinnedEdgeId] = useState<string | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number } | null>(null);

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
    setHoveredNodeId(null);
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

  const resolvedSelectedFedKey = useMemo(() => {
    if (selectedFederatedGroupKey) return selectedFederatedGroupKey;
    if (!selectedExternalDelegationId) return null;
    const matched = layout.federatedGroups.find((g) =>
      g.delegations.some((d) => d.id === selectedExternalDelegationId),
    );
    return matched?.groupKey ?? null;
  }, [selectedFederatedGroupKey, selectedExternalDelegationId, layout.federatedGroups]);

  const focusNodeId = hoveredNodeId ?? resolvedSelectedFedKey ?? selectedBotId ?? null;
  const pathHighlight = useMemo(
    () => computeCausalPathHighlight(focusNodeId, layout.edges),
    [focusNodeId, layout.edges],
  );

  const openEdgeId = pinnedEdgeId ?? hoveredEdgeId;
  const openEdgeLayout = openEdgeId
    ? layout.edges.find((item) => item.id === openEdgeId) ?? null
    : null;

  const updateEdgePopoverPosition = useCallback(() => {
    if (!openEdgeLayout || typeof window === "undefined") {
      setPopoverPos(null);
      return;
    }
    const badgeEl = badgeRefs.current[openEdgeLayout.id];
    const containerEl = containerRef.current;
    let anchorRect: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null =
      null;
    if (badgeEl) {
      const r = badgeEl.getBoundingClientRect();
      anchorRect = {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    } else if (containerEl) {
      const cr = containerEl.getBoundingClientRect();
      const x = cr.left + openEdgeLayout.badgeX - containerEl.scrollLeft;
      const y = cr.top + openEdgeLayout.badgeY;
      anchorRect = { left: x - 14, right: x + 14, top: y - 10, bottom: y + 10, width: 28, height: 20 };
    }
    if (!anchorRect) {
      setPopoverPos(null);
      return;
    }
    setPopoverPos(
      computeClampedEdgePopoverPosition({
        anchorRect,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }),
    );
  }, [openEdgeLayout]);

  useEffect(() => {
    updateEdgePopoverPosition();
  }, [updateEdgePopoverPosition]);

  // Dismiss edge popover cleanly on Escape, outside pointerdown, or scroll; reposition on resize
  useEffect(() => {
    if (!openEdgeLayout || typeof window === "undefined") return;
    const dismiss = () => {
      setPinnedEdgeId(null);
      setHoveredEdgeId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) {
        dismiss();
        return;
      }
      if (popoverRef.current?.contains(target)) return;
      const badgeEl = badgeRefs.current[openEdgeLayout.id];
      if (badgeEl?.contains(target)) return;
      dismiss();
    };
    const onScroll = (e: Event) => {
      // Ignore scrolling inside the popover's own scrollable rounds list
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
        return;
      }
      dismiss();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", updateEdgePopoverPosition);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", updateEdgePopoverPosition);
    };
  }, [openEdgeLayout, updateEdgePopoverPosition]);

  const metricLabel = TOKEN_METRIC_LABELS[metric];
  const hasRemoteNodes = layout.nodes.some((n) => n.isRemote);
  const hasForkEdges = layout.edges.some((e) => e.edgeKind === "fork");

  if (layout.nodes.length === 0) {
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
        {hasForkEdges && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span
              style={{
                width: 14,
                height: 0,
                borderTop: "2px dashed #8b5cf6",
                display: "inline-block",
              }}
            />
            分叉 (Fork)
          </span>
        )}
        {hasRemoteNodes && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span
              style={{
                width: 14,
                height: 0,
                borderTop: "2px dashed #d97706",
                display: "inline-block",
              }}
            />
            🌐 跨 Hub 联邦
          </span>
        )}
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
            data-testid="collab-dag-canvas"
            data-dag-mode={layout.mode}
            data-dag-layers={layout.layers.length}
            style={{
              position: "relative",
              width: layout.width,
              height: layout.height,
              margin: "0 auto",
            }}
          >
            {/* Layer 1: Subtle topological depth column / tier headers */}
            {layout.layers.map((layer) => (
              <div
                key={`layer:${layer.depth}`}
                data-dag-depth={layer.depth}
                style={{
                  position: "absolute",
                  left: layer.x,
                  top: layer.y,
                  width: layer.width,
                  height: 20,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: layout.mode === "expanded" ? "center" : "flex-start",
                  pointerEvents: "none",
                }}
              >
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: "var(--text-muted)",
                    padding: "1px 7px",
                    borderRadius: 999,
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                    letterSpacing: "0.02em",
                  }}
                >
                  {layer.label}
                </span>
              </div>
            ))}

            {/* Layer 2: Directed Bezier edges (strict 1:1 SVG-to-HTML coordinates) */}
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
                <marker
                  id={amberArrowId}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#d97706" />
                </marker>
              </defs>

              {layout.edges.map((item) => {
                const isOnCausalPath = !pathHighlight || pathHighlight.edgeIds.has(item.id);
                const isForkEdge = item.edgeKind === "fork";
                const isFedEdge = item.edgeKind === "federation" || item.isRemote;
                const strokeColor = isForkEdge
                  ? "#8b5cf6"
                  : isFedEdge
                    ? "#d97706"
                    : "#3b82f6";
                const arrowId = isForkEdge
                  ? purpleArrowId
                  : isFedEdge
                    ? amberArrowId
                    : blueArrowId;
                const strokeDasharray = isForkEdge
                  ? "5 3"
                  : item.edgeKind === "federation"
                    ? "6 4"
                    : undefined;

                return (
                  <g
                    key={item.id}
                    data-edge-kind={item.edgeKind}
                    data-remote-edge={item.isRemote ? "true" : "false"}
                    style={{
                      opacity: isOnCausalPath ? 1 : 0.34,
                      transition: "opacity 140ms ease",
                    }}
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
                      stroke={strokeColor}
                      strokeWidth={isOnCausalPath && pathHighlight ? 2.1 : 1.75}
                      strokeDasharray={strokeDasharray}
                      markerEnd={`url(#${arrowId})`}
                    />
                  </g>
                );
              })}
            </svg>

            {/* Layer 3: Interactive Bot Cards (Local + Aggregated Federated + Synced Remote Hops) */}
            {layout.nodes.map((node) => {
              const isOnCausalPath = !pathHighlight || pathHighlight.nodeIds.has(node.id);
              const isTightCard = node.width < 152;
              const tightPadStyle = isTightCard ? { padding: "6px 8px" } : {};

              if (node.kind === "local" && node.bot) {
                const { bot } = node;
                const isActive = Boolean(
                  activeSessionId && bot.sessions.some((s) => s.sessionId === activeSessionId),
                );
                const isSelected = selectedBotId === bot.botId && !resolvedSelectedFedKey;
                const isRunning = bot.status === "running" || bot.status === "checkpointing";
                const hasL2Wait = bot.approvalWaitMs >= 1000;
                const l2Seconds = Math.round(bot.approvalWaitMs / 1000);
                const metricVal = getTokenMetricValue(bot.tokens, metric);
                const cacheHitPct =
                  Number.isFinite(bot.tokens.grossInput) &&
                  bot.tokens.grossInput > 0 &&
                  Number.isFinite(bot.tokens.cachedInput)
                    ? Math.min(100, Math.max(0, Math.round((bot.tokens.cachedInput / bot.tokens.grossInput) * 100)))
                    : null;
                const hasLive = bot.sessions.some((s) => s.hasLiveUsage);

                return (
                  <button
                    key={node.id}
                    type="button"
                    className="nous-trace-bot-node"
                    data-node-id={node.id}
                    data-node-kind="local"
                    data-depth={node.depth}
                    data-selected={isSelected ? "true" : "false"}
                    data-active={isActive ? "true" : "false"}
                    onClick={() => onSelectBot(bot.botId)}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                    style={{
                      left: node.x,
                      top: node.y,
                      width: node.width,
                      height: node.height,
                      opacity: isOnCausalPath ? 1 : 0.42,
                      ...tightPadStyle,
                      ["--bot-accent" as string]: node.color,
                    }}
                    title={`${bot.name} (${node.machineLabel}) · ${metricLabel} ${formatTokenCompact(metricVal)}${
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
                          style={{ padding: "1px 5px", fontSize: 10, flexShrink: 0 }}
                          title={`同 Bot 上下文滚新 ${bot.rolloverCount} 次`}
                        >
                          {`↻×${bot.rolloverCount}`}
                        </span>
                      )}
                    </div>

                    {/* Row 2: Machine pill badge + concise status pill */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        flexWrap: "nowrap",
                        overflow: "hidden",
                        minHeight: 19,
                        width: "100%",
                      }}
                    >
                      <span
                        title={`运行节点：${node.machineLabel}`}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          padding: "1px 5px",
                          borderRadius: 999,
                          background: "var(--bg-subtle)",
                          border: "1px solid var(--border-hairline)",
                          color: "var(--text-secondary)",
                          fontSize: 10,
                          fontWeight: 500,
                          maxWidth: 108,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          flexShrink: 1,
                        }}
                      >
                        <Server size={9} style={{ flexShrink: 0, opacity: 0.78 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {node.machineLabel}
                        </span>
                      </span>

                      {isActive && (
                        <span
                          className="ui-badge ui-badge-accent"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                        >
                          当前
                        </span>
                      )}
                      {isRunning && (
                        <span
                          className="ui-badge ui-badge-accent"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                        >
                          ● 运行中
                        </span>
                      )}
                      {!isRunning && bot.status === "awaiting_approval" && (
                        <span
                          className="ui-badge ui-badge-warn"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                        >
                          待审批
                        </span>
                      )}
                      {!isRunning && bot.status === "interrupted_unknown" && (
                        <span
                          className="ui-badge ui-badge-danger"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                        >
                          异常中断
                        </span>
                      )}
                      {hasL2Wait && (
                        <span
                          className="ui-badge ui-badge-warn mono"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                          title={`L2 审批等待累计 ${l2Seconds}s`}
                        >
                          {`L2 ${l2Seconds}s`}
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
                          <span className="status-dot running" title="实时 step_usage 更新中" />
                        )}
                      </span>
                      {cacheHitPct !== null ? (
                        <span
                          className="mono"
                          style={{
                            fontSize: isTightCard ? 10 : 10.5,
                            color: "var(--text-muted)",
                            whiteSpace: "nowrap",
                          }}
                          title={`缓存命中 ${cacheHitPct}%`}
                        >
                          {isTightCard ? `${cacheHitPct}% 缓` : `${cacheHitPct}% 缓存`}
                        </span>
                      ) : (
                        <span
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            color: "var(--text-muted)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {`${bot.stepCount} 步`}
                        </span>
                      )}
                    </div>
                  </button>
                );
              }

              // Aggregated Cross-Hub Entry Bot Card (`kind === "federated"`)
              if (node.kind === "federated" && node.federatedGroup) {
                const group = node.federatedGroup;
                const statusMeta = getExternalDelegationStatusMeta(group.effectiveStatus);
                const isSelectedFed = resolvedSelectedFedKey === group.groupKey;
                const metricVal = group.tokens ? getTokenMetricValue(group.tokens, metric) : null;
                const cacheHitPct =
                  group.tokens &&
                  Number.isFinite(group.tokens.grossInput) &&
                  group.tokens.grossInput > 0 &&
                  Number.isFinite(group.tokens.cachedInput)
                    ? Math.min(100, Math.max(0, Math.round((group.tokens.cachedInput / group.tokens.grossInput) * 100)))
                    : null;

                const handleSelectFederated = () => {
                  if (onSelectFederatedGroup) {
                    onSelectFederatedGroup(group.groupKey);
                  } else if (onSelectExternalDelegation && group.delegations[0]) {
                    onSelectExternalDelegation(group.delegations[0].id);
                  }
                };

                return (
                  <button
                    key={node.id}
                    type="button"
                    className="nous-trace-bot-node nous-trace-external-node"
                    data-node-id={node.id}
                    data-node-kind="federated"
                    data-federated-group={group.groupKey}
                    data-depth={node.depth}
                    data-selected={isSelectedFed ? "true" : "false"}
                    onClick={handleSelectFederated}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                    style={{
                      left: node.x,
                      top: node.y,
                      width: node.width,
                      height: node.height,
                      opacity: isOnCausalPath ? 1 : 0.42,
                      ...tightPadStyle,
                      borderStyle: isSelectedFed ? "solid" : "dashed",
                      borderColor: isSelectedFed
                        ? "#d97706"
                        : "color-mix(in srgb, #d97706 58%, var(--border-strong))",
                      background: isSelectedFed
                        ? "color-mix(in srgb, #f59e0b 10%, var(--bg-surface))"
                        : "color-mix(in srgb, #f59e0b 4%, var(--bg-surface))",
                      boxShadow: isSelectedFed
                        ? "0 0 0 2px color-mix(in srgb, #f59e0b 24%, transparent), var(--shadow-xs)"
                        : "var(--shadow-xs)",
                      ["--bot-accent" as string]: "#d97706",
                    }}
                    title={[
                      `🌐 ${group.targetHubLabel} / ${group.targetBotName} · 共 ${group.delegationCount} 轮跨 Hub 委派`,
                      `状态：${statusMeta.label} · 累计 ${group.totalStepCount} 步`,
                      metricVal !== null
                        ? `${metricLabel} ${formatTokenCompact(metricVal)}${cacheHitPct !== null ? ` · 缓存命中 ${cacheHitPct}%` : ""}`
                        : "远端 Token 暂未同步",
                    ].join("\n")}
                  >
                    {/* Row 1: Dot + Remote Bot Name + round count pill */}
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
                            fontWeight: 650,
                            color: "var(--text-primary)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {group.targetBotName}
                        </span>
                      </span>
                      <span
                        className={`ui-badge ${statusMeta.badgeClass}`.trim()}
                        style={{ padding: "0 5px", fontSize: 10, flexShrink: 0 }}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    {/* Row 2: Remote Hub pill badge */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        minHeight: 19,
                        width: "100%",
                        overflow: "hidden",
                      }}
                    >
                      <span
                        title={`跨 Hub 联邦域：${group.targetHubLabel}${group.targetProfile ? ` (${group.targetProfile})` : ""}`}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          padding: "1px 6px",
                          borderRadius: 999,
                          background: "color-mix(in srgb, #f59e0b 12%, var(--bg-surface))",
                          border: "1px dashed color-mix(in srgb, var(--status-warn) 65%, var(--border-strong))",
                          color: "var(--status-warn)",
                          fontSize: 10,
                          fontWeight: 600,
                          maxWidth: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <Globe size={9} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {node.machineLabel}
                        </span>
                      </span>
                    </div>

                    {/* Row 3: Synced remote tokens OR rounds + steps summary */}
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
                      {metricVal !== null ? (
                        <>
                          <span
                            className="mono"
                            style={{
                              fontSize: "var(--font-size-sm)",
                              fontWeight: 700,
                              color: "var(--text-primary)",
                            }}
                          >
                            {formatTokenCompact(metricVal)}
                          </span>
                          <span
                            className="mono"
                            style={{
                              fontSize: isTightCard ? 10 : 10.5,
                              color: "var(--text-muted)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {cacheHitPct !== null
                              ? isTightCard
                                ? `${cacheHitPct}% 缓`
                                : `${cacheHitPct}% 缓存`
                              : `${group.totalStepCount} 步`}
                          </span>
                        </>
                      ) : (
                        <>
                          <span
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              fontWeight: 650,
                              color: "var(--text-secondary)",
                            }}
                          >
                            {`${group.delegationCount} 轮 · ${group.totalStepCount} 步`}
                          </span>
                          <span
                            style={{
                              fontSize: 10,
                              color: "var(--text-muted)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            待同步
                          </span>
                        </>
                      )}
                    </div>
                  </button>
                );
              }

              // Synced Downstream Remote Hop Bot Card (`kind === "federated-hop"`)
              if (node.kind === "federated-hop" && node.remoteHop) {
                const hop = node.remoteHop;
                const isSelectedParentGroup = resolvedSelectedFedKey === hop.groupKey;
                const metricVal = getTokenMetricValue(hop.tokens, metric);
                const cacheHitPct =
                  Number.isFinite(hop.tokens.grossInput) &&
                  hop.tokens.grossInput > 0 &&
                  Number.isFinite(hop.tokens.cachedInput)
                    ? Math.min(100, Math.max(0, Math.round((hop.tokens.cachedInput / hop.tokens.grossInput) * 100)))
                    : null;
                const isRunning = hop.status === "running" || hop.status === "checkpointing";

                return (
                  <button
                    key={node.id}
                    type="button"
                    className="nous-trace-bot-node nous-trace-external-node"
                    data-node-id={node.id}
                    data-node-kind="federated-hop"
                    data-federated-group={hop.groupKey}
                    data-depth={node.depth}
                    data-selected={isSelectedParentGroup ? "true" : "false"}
                    onClick={() => {
                      if (onSelectFederatedGroup) {
                        onSelectFederatedGroup(hop.groupKey);
                      } else {
                        const group = layout.federatedGroups.find(
                          (g) => g.groupKey === hop.groupKey,
                        );
                        if (onSelectExternalDelegation && group?.delegations[0]) {
                          onSelectExternalDelegation(group.delegations[0].id);
                        }
                      }
                    }}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                    style={{
                      left: node.x,
                      top: node.y,
                      width: node.width,
                      height: node.height,
                      opacity: isOnCausalPath ? 1 : 0.42,
                      ...tightPadStyle,
                      borderStyle: "dashed",
                      borderColor: isSelectedParentGroup
                        ? "#d97706"
                        : "color-mix(in srgb, #d97706 48%, var(--border-strong))",
                      background: "color-mix(in srgb, #f59e0b 3%, var(--bg-surface))",
                      ["--bot-accent" as string]: node.color,
                    }}
                    title={`🌐 ${hop.targetHubLabel} / ${hop.name} (远端下游子跳) · ${metricLabel} ${formatTokenCompact(metricVal)}${
                      cacheHitPct !== null ? ` · 缓存命中 ${cacheHitPct}%` : ""
                    }`}
                  >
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
                          {hop.name}
                        </span>
                      </span>
                      {isRunning ? (
                        <span
                          className="ui-badge ui-badge-accent"
                          style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                        >
                          ● 运行中
                        </span>
                      ) : (
                        <span
                          className="mono"
                          style={{ fontSize: 10, color: "var(--text-muted)", flexShrink: 0 }}
                        >
                          {`${hop.stepCount} 步`}
                        </span>
                      )}
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        minHeight: 19,
                        width: "100%",
                        overflow: "hidden",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          padding: "1px 6px",
                          borderRadius: 999,
                          background: "color-mix(in srgb, #f59e0b 10%, var(--bg-surface))",
                          border: "1px dashed color-mix(in srgb, var(--status-warn) 55%, var(--border-strong))",
                          color: "var(--status-warn)",
                          fontSize: 10,
                          fontWeight: 550,
                          maxWidth: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <Globe size={9} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {node.machineLabel}
                        </span>
                      </span>
                    </div>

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
                        }}
                      >
                        {formatTokenCompact(metricVal)}
                      </span>
                      {cacheHitPct !== null && (
                        <span
                          className="mono"
                          style={{
                            fontSize: isTightCard ? 10 : 10.5,
                            color: "var(--text-muted)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {isTightCard ? `${cacheHitPct}% 缓` : `${cacheHitPct}% 缓存`}
                        </span>
                      )}
                    </div>
                  </button>
                );
              }

              return null;
            })}

            {/* Layer 4: Interactive `×N` / `🌐 ×N` / `Fork` edge badges */}
            {layout.edges.map((item) => {
              const isOpen = openEdgeId === item.id;
              const isForkEdge = item.edgeKind === "fork";
              const isFedEdge = item.edgeKind === "federation" || item.isRemote;
              const isOnCausalPath = !pathHighlight || pathHighlight.edgeIds.has(item.id);
              const nativeTitle = formatEdgeNativeTooltip(item);
              const badgeText =
                isForkEdge && item.edge
                  ? formatForkEdgeLabel(item.edge)
                  : item.edgeKind === "federation"
                    ? `×${item.roundCount}`
                    : `×${item.roundCount}`;

              return (
                <button
                  key={`badge:${item.id}`}
                  ref={(el) => {
                    badgeRefs.current[item.id] = el;
                  }}
                  type="button"
                  className="nous-trace-edge-badge"
                  data-edge-kind={item.edgeKind}
                  data-open={isOpen ? "true" : "false"}
                  style={{
                    left: item.badgeX,
                    top: item.badgeY,
                    opacity: isOnCausalPath ? 1 : 0.4,
                    ...(isForkEdge
                      ? {
                          borderColor: "var(--accent-delegation)",
                          color: "var(--accent-delegation)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                        }
                      : isFedEdge
                        ? {
                            borderColor: "var(--status-warn)",
                            borderStyle: item.edgeKind === "federation" ? "dashed" : "solid",
                            color: "var(--status-warn)",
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
                      : item.edgeKind === "federation"
                        ? `${item.fromBotName} 跨 Hub 委派给 ${item.toBotName} 共 ${item.roundCount} 轮`
                        : `${item.fromBotName} 委派给 ${item.toBotName} 共 ${item.roundCount} 轮`
                  }
                  onMouseEnter={() => setHoveredEdgeId(item.id)}
                  onMouseLeave={() => setHoveredEdgeId((prev) => (prev === item.id ? null : prev))}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPinnedEdgeId((prev) => (prev === item.id ? null : item.id));
                    if (item.edgeKind === "federation") {
                      if (onSelectFederatedGroup) {
                        onSelectFederatedGroup(item.toNodeId);
                      } else if (onSelectExternalDelegation && item.federatedDelegations?.[0]) {
                        onSelectExternalDelegation(item.federatedDelegations[0].id);
                      }
                    } else if (!item.isRemote) {
                      onSelectBot(item.toNodeId);
                    }
                  }}
                >
                  {isForkEdge && <GitFork size={10} style={{ flexShrink: 0 }} />}
                  {item.edgeKind === "federation" && <Globe size={9} style={{ flexShrink: 0 }} />}
                  <span>{badgeText}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Floating viewport-clamped round-detail popover for hovered/clicked `×N` badge */}
        {openEdgeLayout &&
          (() => {
            const popoverNode = (
              <div
                ref={popoverRef}
                data-testid="collab-edge-popover"
                className="nous-trace-edge-popover"
                style={
                  popoverPos
                    ? {
                        position: "fixed",
                        left: popoverPos.left,
                        top: popoverPos.top,
                        zIndex: 1200,
                      }
                    : {
                        left: Math.max(
                          8,
                          Math.min(
                            openEdgeLayout.badgeX - 130,
                            Math.max(8, (measuredWidth ?? layout.width) - 304),
                          ),
                        ),
                        top:
                          openEdgeLayout.badgeY > layout.height * 0.55
                            ? Math.max(6, openEdgeLayout.badgeY - 130)
                            : Math.min(layout.height - 24, openEdgeLayout.badgeY + 14),
                      }
                }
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
                    {openEdgeLayout.edgeKind === "fork"
                      ? `${openEdgeLayout.fromBotName} ⑂ ${openEdgeLayout.toBotName} · 分叉 ${openEdgeLayout.roundCount} 次`
                      : openEdgeLayout.edgeKind === "federation"
                        ? `${openEdgeLayout.fromBotName} ⇢ ${openEdgeLayout.toBotName} · 跨 Hub ${openEdgeLayout.roundCount} 轮`
                        : `${openEdgeLayout.fromBotName} → ${openEdgeLayout.toBotName} · 共 ${openEdgeLayout.roundCount} 轮${
                            openEdgeLayout.reportCount > 0
                              ? ` · 回传 ${openEdgeLayout.reportCount} 次`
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
                  {openEdgeLayout.edgeKind === "federation" ? (
                    (openEdgeLayout.federatedDelegations ?? []).map((d) => {
                      const st = getExternalDelegationStatusMeta(d.status);
                      const safePr = d.prUrl && isSafeExternalHttpUrl(d.prUrl) ? d.prUrl : null;
                      const remoteUrl = resolveRemoteSessionOpenUrl(d);
                      return (
                        <div
                          key={d.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            lineHeight: 1.4,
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
                              className={`ui-badge ${st.badgeClass}`.trim()}
                              style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                            >
                              {st.label}
                            </span>
                            <span
                              style={{
                                color: "var(--text-primary)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {sanitizeSessionTitle(d.title, 42) || d.remoteSessionId.slice(0, 12)}
                            </span>
                          </span>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                            {safePr && (
                              <a
                                href={safePr}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="ui-badge ui-badge-accent mono"
                                style={{ fontSize: 9.5, padding: "0 4px", textDecoration: "none" }}
                              >
                                {formatExternalPrChipLabel(safePr)}
                              </a>
                            )}
                            {remoteUrl && (
                              <a
                                href={remoteUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="打开远端会话"
                                style={{ color: "var(--text-muted)", display: "inline-flex" }}
                              >
                                <ExternalLink size={10} />
                              </a>
                            )}
                          </span>
                        </div>
                      );
                    })
                  ) : (openEdgeLayout.edge?.rounds.length ?? 0) === 0 ? (
                    <span style={{ color: "var(--text-muted)" }}>
                      {openEdgeLayout.isRemote
                        ? `远端 Hub 委派 ${openEdgeLayout.roundCount} 轮${openEdgeLayout.reportCount > 0 ? ` · 回传 ${openEdgeLayout.reportCount} 次` : ""}`
                        : "无详细轮次记录"}
                    </span>
                  ) : (
                    openEdgeLayout.edge!.rounds.map((r) => {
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
                          <span className="mono" style={{ color: "var(--text-muted)", flexShrink: 0 }}>
                            {formatRoundClock(r.createdAt)}
                          </span>
                          <span
                            className={`ui-badge ${
                              openEdgeLayout.edgeKind === "fork"
                                ? "ui-badge-accent"
                                : r.isContinuation
                                  ? "ui-badge-warn"
                                  : "ui-badge-accent"
                            }`}
                            style={{
                              padding: "0 5px",
                              fontSize: 10,
                              flexShrink: 0,
                              ...(openEdgeLayout.edgeKind === "fork"
                                ? {
                                    background: "color-mix(in srgb, var(--accent-delegation) 15%, transparent)",
                                    color: "var(--accent-delegation)",
                                  }
                                : {}),
                            }}
                          >
                            {openEdgeLayout.edgeKind === "fork"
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
            );
            return typeof document !== "undefined"
              ? createPortal(popoverNode, document.body)
              : popoverNode;
          })()}
      </div>
    </div>
  );
}
