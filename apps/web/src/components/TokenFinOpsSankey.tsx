import { useEffect, useMemo, useState } from "react";
import { Globe } from "lucide-react";
import type {
  ExternalDelegationRecord,
  ExternalDelegationStatus,
  TaskTraceResponse,
  TokenQuadrant,
} from "../lib/api.js";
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

// ============================================================================
// Shared Cross-Hub Remote Sub-Trace Types & Aggregator (Zero Circular Imports)
// ============================================================================

export interface RemoteSubTraceBot {
  botId: string;
  name: string;
  nodeName?: string;
  status: string;
  stepCount: number;
  tokens: TokenQuadrant;
  isEntryBot?: boolean;
}

export interface RemoteSubTraceEdge {
  fromBotId: string;
  toBotId: string;
  kind: "delegation" | "fork";
  roundCount: number;
  reportCount?: number;
}

export interface RemoteSubTrace {
  bots: RemoteSubTraceBot[];
  edges: RemoteSubTraceEdge[];
  tokens?: TokenQuadrant;
  syncedAt: number;
}

export type ExternalDelegationWithRemoteTrace = ExternalDelegationRecord & {
  remoteTrace?: RemoteSubTrace;
  remoteTraceUnavailable?: boolean;
};

export function getExternalRemoteTrace(
  delegation: ExternalDelegationRecord,
): RemoteSubTrace | undefined {
  const candidate = (delegation as ExternalDelegationWithRemoteTrace).remoteTrace;
  if (!candidate || !Array.isArray(candidate.bots) || !Array.isArray(candidate.edges)) {
    return undefined;
  }
  return candidate;
}

export function isExternalRemoteTraceUnavailable(delegation: ExternalDelegationRecord): boolean {
  return Boolean((delegation as ExternalDelegationWithRemoteTrace).remoteTraceUnavailable);
}

export function makeFederatedGroupKey(targetHubLabel: string, targetBotName: string): string {
  const hub = targetHubLabel.trim() || "External Hub";
  const bot = targetBotName.trim() || "RemoteBot";
  return `fed::${hub}::${bot}`;
}

export function makeFederatedHopNodeId(targetHubLabel: string, remoteBotId: string): string {
  const hub = targetHubLabel.trim() || "External Hub";
  return `fedhop::${hub}::${remoteBotId.trim()}`;
}

export interface FederatedBotGroup {
  groupKey: string;
  targetHubLabel: string;
  targetProfile: string | null;
  targetBotName: string;
  nodeName?: string;
  delegations: ExternalDelegationWithRemoteTrace[];
  delegationCount: number;
  runningCount: number;
  completedCount: number;
  failedCount: number;
  effectiveStatus: ExternalDelegationStatus;
  totalStepCount: number;
  hasRemoteTrace: boolean;
  remoteTraceUnavailable: boolean;
  tokens: TokenQuadrant | null;
  parentBotCounts: Array<{
    parentBotId: string;
    count: number;
    delegations: ExternalDelegationWithRemoteTrace[];
  }>;
}

export interface FederatedRemoteHopBot {
  nodeId: string;
  remoteBotId: string;
  groupKey: string;
  targetHubLabel: string;
  targetProfile: string | null;
  name: string;
  nodeName?: string;
  status: string;
  stepCount: number;
  tokens: TokenQuadrant;
}

export interface FederatedRemoteHopEdge {
  fromNodeId: string;
  toNodeId: string;
  kind: "delegation" | "fork";
  roundCount: number;
  reportCount: number;
  targetHubLabel: string;
}

export interface AggregatedFederatedTopology {
  groups: FederatedBotGroup[];
  remoteHops: FederatedRemoteHopBot[];
  remoteEdges: FederatedRemoteHopEdge[];
  unsyncedDelegationCount: number;
}

/**
 * Returns `n` when finite and `> 0`, otherwise `0`.
 * Guards all Sankey & attribution token/ratio calculations against `NaN`/`Infinity`.
 */
export function safeNonNegFinite(n: unknown): number {
  const num = typeof n === "number" ? n : Number(n);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function emptyQuadrant(): TokenQuadrant {
  return {
    grossInput: 0,
    cachedInput: 0,
    uncachedInput: 0,
    output: 0,
    weightedCostUnits: 0,
  };
}

function sanitizeTokenQuadrant(q: TokenQuadrant | null | undefined): TokenQuadrant {
  if (!q) return emptyQuadrant();
  return {
    grossInput: safeNonNegFinite(q.grossInput),
    cachedInput: safeNonNegFinite(q.cachedInput),
    uncachedInput: safeNonNegFinite(q.uncachedInput),
    output: safeNonNegFinite(q.output),
    weightedCostUnits: safeNonNegFinite(q.weightedCostUnits),
  };
}

function addQuadrants(a: TokenQuadrant, b: TokenQuadrant): TokenQuadrant {
  const sa = sanitizeTokenQuadrant(a);
  const sb = sanitizeTokenQuadrant(b);
  return {
    grossInput: sa.grossInput + sb.grossInput,
    cachedInput: sa.cachedInput + sb.cachedInput,
    uncachedInput: sa.uncachedInput + sb.uncachedInput,
    output: sa.output + sb.output,
    weightedCostUnits: sa.weightedCostUnits + sb.weightedCostUnits,
  };
}

function computeSafeCacheHitRatio(tokens: TokenQuadrant): number {
  const gross = safeNonNegFinite(tokens.grossInput);
  const cached = safeNonNegFinite(tokens.cachedInput);
  if (gross <= 0) return 0;
  return Math.min(1, Math.max(0, cached / gross));
}

function resolveEffectiveExternalStatus(
  statuses: readonly ExternalDelegationStatus[],
): ExternalDelegationStatus {
  const priority: ExternalDelegationStatus[] = [
    "running",
    "pending",
    "failed",
    "completed",
    "cancelled",
  ];
  for (const p of priority) {
    if (statuses.includes(p)) return p;
  }
  return "completed";
}

function mergeRemoteBotStatus(current: string, incoming: string): string {
  const order = [
    "awaiting_approval",
    "running",
    "checkpointing",
    "interrupted_unknown",
    "failed",
    "paused",
    "idle",
    "completed",
    "closed",
  ];
  const ci = order.indexOf(current);
  const ii = order.indexOf(incoming);
  if (ii >= 0 && (ci < 0 || ii < ci)) return incoming;
  return current || incoming || "idle";
}

/**
 * Aggregates repeated cross-Hub delegations by `(targetHubLabel, targetBotName)` into clean
 * federated Bot nodes, merges synced `remoteTrace` entry tokens + downstream hops (`L2`, `L3`, ...),
 * and deduplicates repeated entries referencing the same `remoteSessionId` so tokens never double-count.
 */
export function extractAggregatedFederatedTopology(
  trace: TaskTraceResponse,
): AggregatedFederatedTopology {
  const rawExternal = (trace.externalDelegations ?? []) as ExternalDelegationWithRemoteTrace[];
  if (rawExternal.length === 0) {
    return { groups: [], remoteHops: [], remoteEdges: [], unsyncedDelegationCount: 0 };
  }

  const resolveParentBotId = (delegation: ExternalDelegationRecord): string | null => {
    const direct = trace.bots.find((b) =>
      b.sessions.some((s) => s.sessionId === delegation.parentSessionId),
    );
    if (direct) return direct.botId;
    const byRoot = trace.bots.find((b) =>
      b.sessions.some((s) => s.sessionId === delegation.rootSessionId),
    );
    return byRoot?.botId ?? trace.bots[0]?.botId ?? null;
  };

  const groupOrder: string[] = [];
  const groupBuckets = new Map<
    string,
    {
      groupKey: string;
      targetHubLabel: string;
      targetProfile: string | null;
      targetBotName: string;
      delegations: ExternalDelegationWithRemoteTrace[];
    }
  >();

  let unsyncedDelegationCount = 0;

  for (const d of rawExternal) {
    const hubLabel = d.targetHubLabel.trim() || "External Hub";
    const botName = d.targetBotName.trim() || "RemoteBot";
    const key = makeFederatedGroupKey(hubLabel, botName);
    if (!getExternalRemoteTrace(d)) {
      unsyncedDelegationCount += 1;
    }
    const existing = groupBuckets.get(key);
    if (existing) {
      existing.delegations.push(d);
      if (!existing.targetProfile && d.targetProfile?.trim()) {
        existing.targetProfile = d.targetProfile.trim();
      }
    } else {
      groupOrder.push(key);
      groupBuckets.set(key, {
        groupKey: key,
        targetHubLabel: hubLabel,
        targetProfile: d.targetProfile?.trim() || null,
        targetBotName: botName,
        delegations: [d],
      });
    }
  }

  const remoteHopMap = new Map<string, FederatedRemoteHopBot>();
  const remoteEdgeMap = new Map<string, FederatedRemoteHopEdge>();
  const groups: FederatedBotGroup[] = [];

  for (const key of groupOrder) {
    const bucket = groupBuckets.get(key)!;
    const parentMap = new Map<string, ExternalDelegationWithRemoteTrace[]>();
    let runningCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let directStepSum = 0;
    let hasRemoteTrace = false;
    let entryTokens = emptyQuadrant();
    let entryRemoteStepSum = 0;
    let entryNodeName: string | undefined;

    const seenRemoteSessions = new Set<string>();

    for (const d of bucket.delegations) {
      if (d.status === "running" || d.status === "pending") runningCount += 1;
      else if (d.status === "completed") completedCount += 1;
      else if (d.status === "failed" || d.status === "cancelled") failedCount += 1;
      directStepSum += safeNonNegFinite(d.stepCount);

      const parentBotId = resolveParentBotId(d);
      if (parentBotId) {
        const list = parentMap.get(parentBotId) ?? [];
        list.push(d);
        parentMap.set(parentBotId, list);
      }

      const rt = getExternalRemoteTrace(d);
      if (!rt) continue;
      hasRemoteTrace = true;

      const dedupeRemoteKey = `${bucket.targetHubLabel}::${d.remoteSessionId.trim() || d.id}`;
      if (seenRemoteSessions.has(dedupeRemoteKey)) {
        continue;
      }
      seenRemoteSessions.add(dedupeRemoteKey);

      const entryBot =
        rt.bots.find((b) => b.isEntryBot) ??
        rt.bots.find(
          (b) => b.name.trim().toLowerCase() === bucket.targetBotName.trim().toLowerCase(),
        ) ??
        rt.bots[0];

      const remoteBotIdToGraphId = new Map<string, string>();

      for (const rb of rt.bots) {
        const cleanRbTokens = sanitizeTokenQuadrant(rb.tokens);
        if (entryBot && rb.botId === entryBot.botId) {
          remoteBotIdToGraphId.set(rb.botId, bucket.groupKey);
          entryTokens = addQuadrants(entryTokens, cleanRbTokens);
          entryRemoteStepSum += safeNonNegFinite(rb.stepCount);
          if (!entryNodeName && rb.nodeName?.trim()) {
            entryNodeName = rb.nodeName.trim();
          }
        } else {
          const hopId = makeFederatedHopNodeId(bucket.targetHubLabel, rb.botId);
          remoteBotIdToGraphId.set(rb.botId, hopId);
          const existingHop = remoteHopMap.get(hopId);
          if (existingHop) {
            existingHop.tokens = addQuadrants(existingHop.tokens, cleanRbTokens);
            existingHop.stepCount += safeNonNegFinite(rb.stepCount);
            existingHop.status = mergeRemoteBotStatus(existingHop.status, rb.status);
            if (!existingHop.nodeName && rb.nodeName?.trim()) {
              existingHop.nodeName = rb.nodeName.trim();
            }
          } else {
            remoteHopMap.set(hopId, {
              nodeId: hopId,
              remoteBotId: rb.botId,
              groupKey: bucket.groupKey,
              targetHubLabel: bucket.targetHubLabel,
              targetProfile: bucket.targetProfile,
              name: rb.name,
              ...(rb.nodeName?.trim() ? { nodeName: rb.nodeName.trim() } : {}),
              status: rb.status,
              stepCount: safeNonNegFinite(rb.stepCount),
              tokens: cleanRbTokens,
            });
          }
        }
      }

      for (const re of rt.edges) {
        const mappedFrom =
          remoteBotIdToGraphId.get(re.fromBotId) ??
          makeFederatedHopNodeId(bucket.targetHubLabel, re.fromBotId);
        const mappedTo =
          remoteBotIdToGraphId.get(re.toBotId) ??
          makeFederatedHopNodeId(bucket.targetHubLabel, re.toBotId);
        if (mappedFrom === mappedTo) continue;
        const edgeKey = `${mappedFrom}->${mappedTo}::${re.kind}`;
        const existingEdge = remoteEdgeMap.get(edgeKey);
        if (existingEdge) {
          existingEdge.roundCount += Math.max(1, re.roundCount);
          existingEdge.reportCount += Math.max(0, re.reportCount ?? 0);
        } else {
          remoteEdgeMap.set(edgeKey, {
            fromNodeId: mappedFrom,
            toNodeId: mappedTo,
            kind: re.kind,
            roundCount: Math.max(1, re.roundCount),
            reportCount: Math.max(0, re.reportCount ?? 0),
            targetHubLabel: bucket.targetHubLabel,
          });
        }
      }
    }

    const parentBotCounts = [...parentMap.entries()].map(([parentBotId, delegations]) => ({
      parentBotId,
      count: delegations.length,
      delegations,
    }));

    groups.push({
      groupKey: bucket.groupKey,
      targetHubLabel: bucket.targetHubLabel,
      targetProfile: bucket.targetProfile,
      targetBotName: bucket.targetBotName,
      ...(entryNodeName ? { nodeName: entryNodeName } : {}),
      delegations: bucket.delegations,
      delegationCount: bucket.delegations.length,
      runningCount,
      completedCount,
      failedCount,
      effectiveStatus: resolveEffectiveExternalStatus(bucket.delegations.map((d) => d.status)),
      totalStepCount: Math.max(directStepSum, entryRemoteStepSum),
      hasRemoteTrace,
      remoteTraceUnavailable:
        !hasRemoteTrace &&
        bucket.delegations.some(
          (d) => isExternalRemoteTraceUnavailable(d) || !getExternalRemoteTrace(d),
        ),
      tokens: hasRemoteTrace ? entryTokens : null,
      parentBotCounts,
    });
  }

  return {
    groups,
    remoteHops: [...remoteHopMap.values()],
    remoteEdges: [...remoteEdgeMap.values()],
    unsyncedDelegationCount,
  };
}

// ============================================================================
// Token FinOps Sankey & Delegation Flow Attribution Engines
// ============================================================================

export type SankeyBucketKey = "cached" | "uncached" | "output";
export type FinOpsViewMode = "flow" | "sankey";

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

/** Minimum horizontal clearance (px) between any vertical bar and its external SVG text label. */
export const SANKEY_LABEL_BAR_CLEARANCE = 10;

/** Minimum visible ribbon thickness (px) so 1-2% bands remain crisp at ~95% cache hit rates. */
export const SANKEY_MIN_VISIBLE_RIBBON_PX = 3;

export interface TokenSankeyNode {
  id: string;
  layer: 0 | 1 | 2;
  kind: "root" | "bot" | "bucket";
  botId?: string;
  bucketKey?: SankeyBucketKey;
  isRemote?: boolean;
  hubLabel?: string;
  label: string;
  shortLabel: string;
  color: string;
  value: number;
  share: number;
  cacheHitRatio?: number;
  tokens?: TokenQuadrant;
  x: number;
  y: number;
  width: number;
  height: number;
  /** De-collided vertical anchor (`y`) for this node's 2-line SVG label. */
  labelY: number;
  /** Guaranteed outside-bar horizontal anchor (`x`) for this node's SVG label. */
  labelX: number;
  labelAnchor: "start" | "end";
  /** Approximate label bounding box X & width for geometry overlap checks. */
  labelBoxX: number;
  labelBoxWidth: number;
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
  sourceThickness: number;
  targetThickness: number;
}

export interface TokenSankeyBotShare {
  botId: string;
  name: string;
  color: string;
  isRemote: boolean;
  hubLabel?: string;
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
  tokens: TokenQuadrant;
}

export interface TokenSankeyLayout {
  metric: TokenMetricMode;
  width: number;
  height: number;
  totalValue: number;
  unsyncedExternalCount: number;
  nodes: TokenSankeyNode[];
  links: TokenSankeyLink[];
  botShares: TokenSankeyBotShare[];
}

export interface DelegationFlowAttributionNode {
  id: string;
  botId: string;
  parentId: string | null;
  depth: number;
  name: string;
  color: string;
  isRemote: boolean;
  hubLabel?: string;
  nodeName?: string;
  roundCountFromParent: number;
  unsynced: boolean;
  ownValue: number;
  delegatedSubtreeValue: number;
  subtreeValue: number;
  ownShare: number;
  subtreeShare: number;
  cacheHitRatio: number;
  tokens: TokenQuadrant;
  buckets: Record<SankeyBucketKey, number>;
  childIds: string[];
}

export interface DelegationFlowAttributionLayout {
  metric: TokenMetricMode;
  totalValue: number;
  maxDepth: number;
  hasDelegationHierarchy: boolean;
  unsyncedExternalCount: number;
  nodes: DelegationFlowAttributionNode[];
}

export interface TokenFinOpsSankeyProps {
  trace: TaskTraceResponse;
  metric: TokenMetricMode;
  mode: "compact" | "expanded";
  selectedBotId?: string | null;
  onSelectBot: (botId: string) => void;
  defaultView?: FinOpsViewMode;
}

function computeBotBucketFlows(
  tokens: TokenQuadrant,
  metric: TokenMetricMode,
): Record<SankeyBucketKey, number> {
  const cachedIn = Math.max(
    0,
    Math.round(Number.isFinite(tokens.cachedInput) ? tokens.cachedInput : 0),
  );
  const uncachedIn = Math.max(
    0,
    Math.round(Number.isFinite(tokens.uncachedInput) ? tokens.uncachedInput : 0),
  );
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

interface UnifiedFinOpsParticipant {
  id: string;
  botId: string;
  name: string;
  color: string;
  isRemote: boolean;
  hubLabel?: string;
  nodeName?: string;
  unsynced: boolean;
  tokens: TokenQuadrant;
  buckets: Record<SankeyBucketKey, number>;
  flowValue: number;
  metricValue: number;
  cacheHitRatio: number;
}

function collectUnifiedFinOpsParticipants(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
): {
  participants: UnifiedFinOpsParticipant[];
  fedTopology: AggregatedFederatedTopology;
} {
  const fedTopology = extractAggregatedFederatedTopology(trace);
  const participants: UnifiedFinOpsParticipant[] = [];
  let colorIndex = 0;

  for (const bot of trace.bots) {
    const color = getBotVizColor(colorIndex++);
    const cleanTokens = sanitizeTokenQuadrant(bot.tokens);
    const buckets = computeBotBucketFlows(cleanTokens, metric);
    const flowValue = buckets.cached + buckets.uncached + buckets.output;
    const metricValue = safeNonNegFinite(getTokenMetricValue(cleanTokens, metric));
    const cacheHitRatio = computeSafeCacheHitRatio(cleanTokens);
    participants.push({
      id: bot.botId,
      botId: bot.botId,
      name: bot.name,
      color,
      isRemote: false,
      nodeName: bot.nodeName?.trim() || bot.nodeId,
      unsynced: false,
      tokens: cleanTokens,
      buckets,
      flowValue,
      metricValue,
      cacheHitRatio,
    });
  }

  for (const group of fedTopology.groups) {
    const color = getBotVizColor(colorIndex++);
    const tokens = sanitizeTokenQuadrant(group.tokens);
    const buckets = computeBotBucketFlows(tokens, metric);
    const flowValue = buckets.cached + buckets.uncached + buckets.output;
    const metricValue = safeNonNegFinite(getTokenMetricValue(tokens, metric));
    const cacheHitRatio = computeSafeCacheHitRatio(tokens);
    participants.push({
      id: group.groupKey,
      botId: group.groupKey,
      name: group.targetBotName,
      color,
      isRemote: true,
      hubLabel: group.targetHubLabel,
      ...(group.nodeName ? { nodeName: group.nodeName } : {}),
      unsynced: !group.hasRemoteTrace,
      tokens,
      buckets,
      flowValue,
      metricValue,
      cacheHitRatio,
    });
  }

  for (const hop of fedTopology.remoteHops) {
    const color = getBotVizColor(colorIndex++);
    const cleanTokens = sanitizeTokenQuadrant(hop.tokens);
    const buckets = computeBotBucketFlows(cleanTokens, metric);
    const flowValue = buckets.cached + buckets.uncached + buckets.output;
    const metricValue = safeNonNegFinite(getTokenMetricValue(cleanTokens, metric));
    const cacheHitRatio = computeSafeCacheHitRatio(cleanTokens);
    participants.push({
      id: hop.nodeId,
      botId: hop.nodeId,
      name: hop.name,
      color,
      isRemote: true,
      hubLabel: hop.targetHubLabel,
      ...(hop.nodeName ? { nodeName: hop.nodeName } : {}),
      unsynced: false,
      tokens: cleanTokens,
      buckets,
      flowValue,
      metricValue,
      cacheHitRatio,
    });
  }

  return { participants, fedTopology };
}

/**
 * Computes the unified Sankey root total (including model output and synced remote bots) for a
 * `TaskTraceResponse`, matching `computeTokenSankeyLayout(trace, metric).totalValue` bit-for-bit.
 */
export function computeTokenSankeyFlowTotal(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
): number {
  const { participants } = collectUnifiedFinOpsParticipants(trace, metric);
  if (participants.length === 0) {
    return computeTokenFlowValue(trace.summary.tokens, metric);
  }
  return participants.reduce((sum, p) => sum + p.flowValue, 0);
}

/**
 * Mode 1 engine: computes hierarchical multi-hop Delegation Flow Attribution (`L0 -> L1 -> L2`),
 * separating each Bot's **own token consumption** from its **downstream delegated subtree total**,
 * including synced remote federated Bots (`🌐`).
 */
export function computeDelegationFlowAttribution(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
): DelegationFlowAttributionLayout {
  const { participants, fedTopology } = collectUnifiedFinOpsParticipants(trace, metric);
  if (participants.length === 0) {
    return {
      metric,
      totalValue: 0,
      maxDepth: 0,
      hasDelegationHierarchy: false,
      unsyncedExternalCount: fedTopology.unsyncedDelegationCount,
      nodes: [],
    };
  }

  const byId = new Map(participants.map((p) => [p.id, p]));
  const totalValue = participants.reduce((sum, p) => sum + p.flowValue, 0);

  // Build directed adjacency with round counts
  const outgoing = new Map<string, Array<{ toId: string; roundCount: number }>>();
  for (const p of participants) outgoing.set(p.id, []);

  const pushEdge = (fromId: string, toId: string, roundCount: number) => {
    if (fromId === toId || !byId.has(fromId) || !byId.has(toId)) return;
    const list = outgoing.get(fromId)!;
    const existing = list.find((e) => e.toId === toId);
    if (existing) {
      existing.roundCount += Math.max(1, roundCount);
    } else {
      list.push({ toId, roundCount: Math.max(1, roundCount) });
    }
  };

  for (const edge of trace.edges) {
    pushEdge(edge.fromBotId, edge.toBotId, edge.roundCount);
  }
  for (const group of fedTopology.groups) {
    for (const pc of group.parentBotCounts) {
      pushEdge(pc.parentBotId, group.groupKey, pc.count);
    }
  }
  for (const re of fedTopology.remoteEdges) {
    pushEdge(re.fromNodeId, re.toNodeId, re.roundCount);
  }

  // BFS shortest-path spanning tree from root Bot (cycle-safe)
  const rootLocalBot =
    trace.bots.find((b) => b.sessions.some((s) => s.sessionId === trace.rootSessionId)) ??
    trace.bots[0];
  const rootId = rootLocalBot?.botId ?? participants[0]!.id;

  const parentOf = new Map<string, { parentId: string | null; roundCount: number }>();
  const depthOf = new Map<string, number>();
  const childrenOf = new Map<string, string[]>();
  for (const p of participants) childrenOf.set(p.id, []);

  const queue: string[] = [rootId];
  parentOf.set(rootId, { parentId: null, roundCount: 0 });
  depthOf.set(rootId, 0);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const cd = depthOf.get(cur) ?? 0;
    for (const edge of outgoing.get(cur) ?? []) {
      if (!depthOf.has(edge.toId)) {
        depthOf.set(edge.toId, cd + 1);
        parentOf.set(edge.toId, { parentId: cur, roundCount: edge.roundCount });
        childrenOf.get(cur)!.push(edge.toId);
        queue.push(edge.toId);
      }
    }
  }

  // Attach any disconnected nodes under root (or depth 0 if root is missing)
  for (const p of participants) {
    if (depthOf.has(p.id)) continue;
    const attachParent = p.id !== rootId ? rootId : null;
    depthOf.set(p.id, attachParent ? 1 : 0);
    parentOf.set(p.id, { parentId: attachParent, roundCount: 0 });
    if (attachParent) {
      childrenOf.get(attachParent)!.push(p.id);
    }
    const subQueue = [p.id];
    while (subQueue.length > 0) {
      const cur = subQueue.shift()!;
      const cd = depthOf.get(cur) ?? 0;
      for (const edge of outgoing.get(cur) ?? []) {
        if (!depthOf.has(edge.toId)) {
          depthOf.set(edge.toId, cd + 1);
          parentOf.set(edge.toId, { parentId: cur, roundCount: edge.roundCount });
          childrenOf.get(cur)!.push(edge.toId);
          subQueue.push(edge.toId);
        }
      }
    }
  }

  // Post-order subtree rollup + pre-order DFS traversal for clean tree display order
  const subtreeSum = new Map<string, number>();
  const computeSubtree = (nodeId: string): number => {
    const own = byId.get(nodeId)?.flowValue ?? 0;
    let sum = own;
    for (const cid of childrenOf.get(nodeId) ?? []) {
      sum += computeSubtree(cid);
    }
    subtreeSum.set(nodeId, sum);
    return sum;
  };
  computeSubtree(rootId);
  for (const p of participants) {
    if (!subtreeSum.has(p.id)) computeSubtree(p.id);
  }

  const orderedIds: string[] = [];
  const visitedOrder = new Set<string>();
  const visitPreOrder = (nodeId: string) => {
    if (visitedOrder.has(nodeId)) return;
    visitedOrder.add(nodeId);
    orderedIds.push(nodeId);
    for (const cid of childrenOf.get(nodeId) ?? []) {
      visitPreOrder(cid);
    }
  };
  visitPreOrder(rootId);
  for (const p of participants) visitPreOrder(p.id);

  const nodes: DelegationFlowAttributionNode[] = orderedIds.map((id) => {
    const p = byId.get(id)!;
    const pInfo = parentOf.get(id) ?? { parentId: null, roundCount: 0 };
    const stVal = subtreeSum.get(id) ?? p.flowValue;
    const delegatedVal = Math.max(0, stVal - p.flowValue);
    return {
      id: p.id,
      botId: p.botId,
      parentId: pInfo.parentId,
      depth: depthOf.get(id) ?? 0,
      name: p.name,
      color: p.color,
      isRemote: p.isRemote,
      ...(p.hubLabel ? { hubLabel: p.hubLabel } : {}),
      ...(p.nodeName ? { nodeName: p.nodeName } : {}),
      roundCountFromParent: pInfo.roundCount,
      unsynced: p.unsynced,
      ownValue: p.flowValue,
      delegatedSubtreeValue: delegatedVal,
      subtreeValue: stVal,
      ownShare: totalValue > 0 ? p.flowValue / totalValue : 0,
      subtreeShare: totalValue > 0 ? stVal / totalValue : 0,
      cacheHitRatio: p.cacheHitRatio,
      tokens: p.tokens,
      buckets: p.buckets,
      childIds: [...(childrenOf.get(id) ?? [])],
    };
  });

  const maxDepth = Math.max(0, ...nodes.map((n) => n.depth));
  return {
    metric,
    totalValue,
    maxDepth,
    hasDelegationHierarchy: maxDepth >= 1 || fedTopology.groups.length > 0,
    unsyncedExternalCount: fedTopology.unsyncedDelegationCount,
    nodes,
  };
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
  const defaultGap = count > 1 ? Math.min(16, Math.floor((usableHeight * 0.24) / (count - 1))) : 0;
  const maxFeasibleGap =
    count > 1 ? Math.max(0, Math.floor((usableHeight - count * 10) / (count - 1))) : 0;
  const gap =
    count > 1 ? Math.min(maxFeasibleGap, Math.max(defaultGap, opts?.minGap ?? 0)) : 0;
  const availH = Math.max(count * 6, usableHeight - gap * Math.max(0, count - 1));
  const preferredMinH = opts?.minBarHeight ?? 14;
  const minH =
    availH >= count * preferredMinH ? preferredMinH : Math.max(6, Math.floor(availH / count));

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

/**
 * Distributes ribbon thicknesses within a single bar height so every positive slice gets
 * at least `minThickness` px (clamped safely if there are many slices) while summing exactly
 * to `barHeight`. Prevents 1-2% uncached/output bands from vanishing at 95%+ cache hit rates.
 */
function allocateRibbonThicknesses(
  values: readonly number[],
  barHeight: number,
  minThickness = SANKEY_MIN_VISIBLE_RIBBON_PX,
): number[] {
  const n = values.length;
  if (n === 0 || barHeight <= 0) return [];
  const total = values.reduce((s, v) => s + v, 0);
  if (total <= 0) return new Array<number>(n).fill(barHeight / n);
  const effectiveMin = Math.min(minThickness, barHeight / n);
  const locked = new Array<boolean>(n).fill(false);
  const out = new Array<number>(n).fill(0);

  let remH = barHeight;
  let remV = total;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < n; i++) {
      if (locked[i]) continue;
      const raw = remV > 0 ? (values[i]! / remV) * remH : 0;
      if (raw < effectiveMin) {
        locked[i] = true;
        out[i] = effectiveMin;
        remH = Math.max(0, remH - effectiveMin);
        remV = Math.max(0, remV - values[i]!);
        changed = true;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (!locked[i]) {
      out[i] = remV > 0 ? (values[i]! / remV) * remH : effectiveMin;
    }
  }
  return out;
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

function estimateSvgTextPx(text: string, fontSize = 11.5): number {
  let px = 0;
  for (const ch of text) {
    px += ch.charCodeAt(0) > 0x2e7f ? fontSize * 0.98 : fontSize * 0.62;
  }
  return Math.ceil(px);
}

/**
 * Pure deterministic layout engine for the polished 3-layer Token FinOps Sankey diagram:
 * - Layer 0 (Left): `任务总量` (includes model output & synced remote bots)
 * - Layer 1 (Middle): Participating local & synced remote Bots (`🌐`)
 * - Layer 2 (Right): Cost structure buckets (`cached`, `uncached`, `output`)
 * Guarantees:
 * - Exact flow conservation across all 3 layers
 * - Every text label placed strictly OUTSIDE vertical bars with `>= 10px` horizontal clearance
 * - Minimum visible ribbon thickness (`3px`) and right-column spacing (`>= 18px` bar gap, `>= 46px` label step)
 */
export function computeTokenSankeyLayout(
  trace: TaskTraceResponse,
  metric: TokenMetricMode,
  opts?: { width?: number; height?: number },
): TokenSankeyLayout {
  const { participants, fedTopology } = collectUnifiedFinOpsParticipants(trace, metric);
  const activeBots = participants.filter((p) => p.flowValue > 0);
  const totalValue = participants.reduce((sum, p) => sum + p.flowValue, 0);

  const width = Math.max(480, opts?.width ?? 640);
  const height = Math.max(
    224,
    opts?.height ?? Math.max(264, 120 + Math.max(1, activeBots.length) * 48),
  );
  const padTop = 32;
  const padBottom = 22;
  const padLeft = 108;
  const padRight = 152;
  const nodeWidth = 14;
  const usableH = Math.max(96, height - padTop - padBottom);

  const botShares: TokenSankeyBotShare[] = participants
    .filter((p) => !p.isRemote || p.flowValue > 0)
    .map((entry) => {
      const flowShare = totalValue > 0 ? entry.flowValue / totalValue : 0;
      return {
        botId: entry.botId,
        name: entry.name,
        color: entry.color,
        isRemote: entry.isRemote,
        ...(entry.hubLabel ? { hubLabel: entry.hubLabel } : {}),
        value: entry.flowValue,
        flowValue: entry.flowValue,
        metricValue: entry.metricValue,
        flowShare,
        share: flowShare,
        cacheHitRatio: entry.cacheHitRatio,
        tokens: entry.tokens,
      };
    });

  if (totalValue <= 0) {
    return {
      metric,
      width,
      height,
      totalValue: 0,
      unsyncedExternalCount: fedTopology.unsyncedDelegationCount,
      nodes: [],
      links: [],
      botShares,
    };
  }

  const x0 = padLeft;
  const x2 = width - padRight - nodeWidth;
  // Position x1 so middle label pill (starting at x1 + nodeWidth + 10) has ample room before x2 - 16
  const x1 = x0 + Math.round((x2 - x0) * 0.44);

  const nodes: TokenSankeyNode[] = [];
  const links: TokenSankeyLink[] = [];

  // Layer 0: single Root node
  const grossTotal = participants.reduce((s, p) => s + safeNonNegFinite(p.tokens.grossInput), 0);
  const cachedTotal = participants.reduce((s, p) => s + safeNonNegFinite(p.tokens.cachedInput), 0);
  const uncachedTotal = participants.reduce((s, p) => s + safeNonNegFinite(p.tokens.uncachedInput), 0);
  const outputTotal = participants.reduce((s, p) => s + safeNonNegFinite(p.tokens.output), 0);
  const weightedTotal = participants.reduce((s, p) => s + safeNonNegFinite(p.tokens.weightedCostUnits), 0);
  const rootCacheHitRatio =
    grossTotal > 0 ? Math.min(1, Math.max(0, cachedTotal / grossTotal)) : 0;

  const rootLabelX = x0 - 12;
  const rootLabelW = Math.min(92, x0 - 16);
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
    tokens: {
      grossInput: grossTotal,
      cachedInput: cachedTotal,
      uncachedInput: uncachedTotal,
      output: outputTotal,
      weightedCostUnits: weightedTotal,
    },
    x: x0,
    y: padTop,
    width: nodeWidth,
    height: usableH,
    labelY: padTop + usableH / 2,
    labelX: rootLabelX,
    labelAnchor: "end",
    labelBoxX: rootLabelX - rootLabelW,
    labelBoxWidth: rootLabelW,
  };
  nodes.push(rootNode);

  // Layer 1: positive-flow Bot nodes (local + synced remote)
  const botPlacements = stackColumnHeights(
    activeBots.map((entry) => entry.flowValue),
    totalValue,
    usableH,
    padTop,
    { minGap: 14, minBarHeight: 16 },
  );
  const botLabelYs = computeNonOverlappingLabelYs(botPlacements, 36, padTop + 14, height - 20);
  const botNodeById = new Map<string, TokenSankeyNode>();
  const maxMiddleLabelWidth = Math.max(68, x2 - (x1 + nodeWidth + SANKEY_LABEL_BAR_CLEARANCE) - 16);

  for (let i = 0; i < activeBots.length; i++) {
    const entry = activeBots[i]!;
    const place = botPlacements[i]!;
    const displayName = entry.isRemote ? `${entry.name} · 远端` : entry.name;
    const shortLabel = truncateSvgLabel(displayName, 12);
    const sharePct = Math.round((entry.flowValue / totalValue) * 100);
    const subLine = `${formatTokenCompact(entry.flowValue)} · ${sharePct}%`;
    const estW = Math.min(
      maxMiddleLabelWidth,
      Math.max(estimateSvgTextPx(shortLabel, 11.5), estimateSvgTextPx(subLine, 10.5)) + 10,
    );
    const labelX = x1 + nodeWidth + SANKEY_LABEL_BAR_CLEARANCE;

    const node: TokenSankeyNode = {
      id: `bot:${entry.botId}`,
      layer: 1,
      kind: "bot",
      botId: entry.botId,
      isRemote: entry.isRemote,
      ...(entry.hubLabel ? { hubLabel: entry.hubLabel } : {}),
      label: displayName,
      shortLabel,
      color: entry.color,
      value: entry.flowValue,
      share: entry.flowValue / totalValue,
      cacheHitRatio: entry.cacheHitRatio,
      tokens: entry.tokens,
      x: x1,
      y: place.y,
      width: nodeWidth,
      height: place.height,
      labelY: botLabelYs[i] ?? place.y + place.height / 2,
      labelX,
      labelAnchor: "start",
      labelBoxX: labelX - 4,
      labelBoxWidth: estW,
    };
    nodes.push(node);
    botNodeById.set(entry.botId, node);
  }

  // Layer 2: positive-flow Cost Structure buckets with enforced >= 18px spacing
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
    { minGap: SANKEY_BUCKET_MIN_GAP, minBarHeight: 18 },
  );
  const bucketLabelYs = computeNonOverlappingLabelYs(
    bucketPlacements,
    SANKEY_BUCKET_LABEL_MIN_STEP,
    padTop + 14,
    height - 20,
  );
  const bucketNodeByKey = new Map<SankeyBucketKey, TokenSankeyNode>();
  const bucketLabelX = x2 + nodeWidth + 12;

  for (let i = 0; i < bucketTotals.length; i++) {
    const b = bucketTotals[i]!;
    const place = bucketPlacements[i]!;
    const sharePct = Math.round((b.value / totalValue) * 100);
    const subLine = `${formatTokenCompact(b.value)} · ${sharePct}%`;
    const estW = Math.min(
      padRight - 14,
      Math.max(estimateSvgTextPx(b.meta.shortLabel, 11.5), estimateSvgTextPx(subLine, 10.5)) + 6,
    );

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
      labelX: bucketLabelX,
      labelAnchor: "start",
      labelBoxX: bucketLabelX,
      labelBoxWidth: estW,
    };
    nodes.push(node);
    bucketNodeByKey.set(b.key, node);
  }

  // Layer 0 -> Layer 1 links (Root -> Bot) with minimum visible ribbon thickness
  const rootRibbonHeights = allocateRibbonThicknesses(
    activeBots.map((entry) => entry.flowValue),
    rootNode.height,
  );
  let rootOutOffset = 0;
  for (let i = 0; i < activeBots.length; i++) {
    const entry = activeBots[i]!;
    const botNode = botNodeById.get(entry.botId)!;
    const srcThickness = rootRibbonHeights[i]!;
    const y0Top = rootNode.y + rootOutOffset;
    const y0Bot = y0Top + srcThickness;
    const y1Top = botNode.y;
    const y1Bot = botNode.y + botNode.height;
    rootOutOffset += srcThickness;

    links.push({
      id: `link:root->${entry.botId}`,
      layer: 0,
      sourceId: rootNode.id,
      targetId: botNode.id,
      botId: entry.botId,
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
      sourceThickness: srcThickness,
      targetThickness: botNode.height,
    });
  }

  // Layer 1 -> Layer 2 links (Bot -> Bucket) with minimum visible ribbon thickness on both ends
  const botOutThicknessByPair = new Map<string, number>();
  for (const entry of activeBots) {
    const botNode = botNodeById.get(entry.botId)!;
    const positiveBuckets = bucketTotals.filter((b) => entry.buckets[b.key] > 0);
    const thicknesses = allocateRibbonThicknesses(
      positiveBuckets.map((b) => entry.buckets[b.key]),
      botNode.height,
    );
    positiveBuckets.forEach((b, idx) => {
      botOutThicknessByPair.set(`${entry.botId}::${b.key}`, thicknesses[idx]!);
    });
  }

  const bucketInThicknessByPair = new Map<string, number>();
  for (const b of bucketTotals) {
    const bucketNode = bucketNodeByKey.get(b.key)!;
    const contributingBots = activeBots.filter((entry) => entry.buckets[b.key] > 0);
    const thicknesses = allocateRibbonThicknesses(
      contributingBots.map((entry) => entry.buckets[b.key]),
      bucketNode.height,
    );
    contributingBots.forEach((entry, idx) => {
      bucketInThicknessByPair.set(`${entry.botId}::${b.key}`, thicknesses[idx]!);
    });
  }

  const bucketInOffset = new Map<SankeyBucketKey, number>();
  for (const b of bucketTotals) bucketInOffset.set(b.key, 0);

  for (const entry of activeBots) {
    const botNode = botNodeById.get(entry.botId)!;
    let botOutOffset = 0;
    for (const b of bucketTotals) {
      const val = entry.buckets[b.key];
      if (val <= 0) continue;
      const bucketNode = bucketNodeByKey.get(b.key)!;
      const pairKey = `${entry.botId}::${b.key}`;
      const srcThickness = botOutThicknessByPair.get(pairKey) ?? SANKEY_MIN_VISIBLE_RIBBON_PX;
      const tgtThickness = bucketInThicknessByPair.get(pairKey) ?? SANKEY_MIN_VISIBLE_RIBBON_PX;

      const y0Top = botNode.y + botOutOffset;
      const y0Bot = y0Top + srcThickness;
      const curBucketOffset = bucketInOffset.get(b.key) ?? 0;
      const y1Top = bucketNode.y + curBucketOffset;
      const y1Bot = y1Top + tgtThickness;

      botOutOffset += srcThickness;
      bucketInOffset.set(b.key, curBucketOffset + tgtThickness);

      links.push({
        id: `link:${entry.botId}->${b.key}`,
        layer: 1,
        sourceId: botNode.id,
        targetId: bucketNode.id,
        botId: entry.botId,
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
        sourceThickness: srcThickness,
        targetThickness: tgtThickness,
      });
    }
  }

  return {
    metric,
    width,
    height,
    totalValue,
    unsyncedExternalCount: fedTopology.unsyncedDelegationCount,
    nodes,
    links,
    botShares,
  };
}

function formatRichTokenDetail(
  label: string,
  tokens: TokenQuadrant,
  flowValue: number,
  sharePct: number,
): string {
  const safeTokens = sanitizeTokenQuadrant(tokens);
  const cacheHitPct = Math.round(computeSafeCacheHitRatio(safeTokens) * 100);
  const safeSharePct = Number.isFinite(sharePct) ? Math.round(sharePct) : 0;
  return `${label}: ${formatTokenCompact(safeNonNegFinite(flowValue))} (${safeSharePct}%) · 缓存 ${formatTokenCompact(safeTokens.cachedInput)} (${cacheHitPct}%) · 净新增 ${formatTokenCompact(safeTokens.uncachedInput)} · 输出 ${formatTokenCompact(safeTokens.output)}`;
}

export function TokenFinOpsSankey({
  trace,
  metric,
  mode,
  selectedBotId,
  onSelectBot,
  defaultView,
}: TokenFinOpsSankeyProps) {
  const [hoveredBotId, setHoveredBotId] = useState<string | null>(null);
  const [hoverDetail, setHoverDetail] = useState<string | null>(null);

  const flowLayout = useMemo(() => computeDelegationFlowAttribution(trace, metric), [trace, metric]);
  const sankeyLayout = useMemo(() => computeTokenSankeyLayout(trace, metric), [trace, metric]);

  const preferredDefaultView: FinOpsViewMode =
    defaultView ?? (flowLayout.hasDelegationHierarchy ? "flow" : "sankey");
  const [viewMode, setViewMode] = useState<FinOpsViewMode>(preferredDefaultView);

  // Sync default mode when switching to a brand-new trace root unless user explicitly overrode via prop
  useEffect(() => {
    setViewMode(defaultView ?? (flowLayout.hasDelegationHierarchy ? "flow" : "sankey"));
    setHoverDetail(null);
    setHoveredBotId(null);
  }, [trace.rootSessionId, defaultView, flowLayout.hasDelegationHierarchy]);

  const activeHighlightBotId = hoveredBotId ?? selectedBotId ?? null;
  const metricLabel = TOKEN_METRIC_LABELS[metric];
  const unsyncedCount = sankeyLayout.unsyncedExternalCount;

  if (trace.bots.length === 0 && flowLayout.nodes.length === 0) {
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

  // =========================================================================
  // Compact Mode (Right Inspector Narrow Drawer)
  // =========================================================================
  if (mode === "compact") {
    const positiveShares = sankeyLayout.botShares.filter((b) => b.flowShare > 0);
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
              const displayLabel = item.isRemote ? `${item.name} (${item.hubLabel ?? "远端"})` : item.name;
              return (
                <button
                  key={item.botId}
                  type="button"
                  onClick={() => {
                    if (!item.isRemote) onSelectBot(item.botId);
                  }}
                  onMouseEnter={() => setHoveredBotId(item.botId)}
                  onMouseLeave={() => setHoveredBotId(null)}
                  title={formatRichTokenDetail(
                    displayLabel,
                    item.tokens,
                    item.flowValue,
                    Math.round(item.flowShare * 100),
                  )}
                  style={{
                    flex: `${pct} 0 0%`,
                    minWidth: 4,
                    height: "100%",
                    border: "none",
                    padding: 0,
                    cursor: item.isRemote ? "default" : "pointer",
                    background: item.color,
                    opacity: dimmed ? 0.34 : isSelected ? 1 : 0.9,
                    transition: "opacity 140ms ease",
                  }}
                />
              );
            })
          )}
        </div>

        {/* Clickable Bot legend chips */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {sankeyLayout.botShares.map((item) => {
            const isSelected = selectedBotId === item.botId;
            const sharePct = Math.round(item.flowShare * 100);
            const displayLabel = item.isRemote ? `${item.name} (${item.hubLabel ?? "远端"})` : item.name;
            return (
              <button
                key={item.botId}
                type="button"
                onClick={() => {
                  if (!item.isRemote) onSelectBot(item.botId);
                }}
                onMouseEnter={() => setHoveredBotId(item.botId)}
                onMouseLeave={() => setHoveredBotId(null)}
                title={formatRichTokenDetail(displayLabel, item.tokens, item.flowValue, sharePct)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "3px 8px",
                  borderRadius: "var(--radius-sm)",
                  border: isSelected
                    ? `1px solid ${item.color}`
                    : item.isRemote
                      ? "1px dashed color-mix(in srgb, #d97706 55%, var(--border-strong))"
                      : "1px solid var(--border-hairline)",
                  background: isSelected
                    ? `color-mix(in srgb, ${item.color} 14%, var(--bg-surface))`
                    : "var(--bg-surface)",
                  color: "var(--text-primary)",
                  fontSize: "var(--font-size-xs)",
                  cursor: item.isRemote ? "default" : "pointer",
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
                {item.isRemote && (
                  <Globe size={11} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                )}
                <span
                  style={{
                    fontWeight: isSelected ? 600 : 500,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: 118,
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

        {unsyncedCount > 0 && (
          <div
            data-testid="finops-unsynced-footnote"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            <Globe size={11} color="var(--status-warn)" style={{ flexShrink: 0 }} />
            <span>
              {`另有 ${unsyncedCount} 项跨 Hub 委派暂未同步远端 Token，以上占比仅统计已同步节点`}
            </span>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // Expanded Dual-Mode Visualization (「链路归因」 + 「成本结构桑基」)
  // =========================================================================
  if (sankeyLayout.totalValue <= 0 && flowLayout.nodes.every((n) => n.ownValue <= 0)) {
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

  const rootNode = sankeyLayout.nodes.find((n) => n.layer === 0);
  const botNodes = sankeyLayout.nodes.filter((n) => n.layer === 1);
  const bucketNodes = sankeyLayout.nodes.filter((n) => n.layer === 2);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <div
        style={{
          border: "1px solid var(--border-hairline)",
          borderRadius: "var(--radius-md)",
          background: "var(--bg-surface)",
          padding: "9px 11px 8px",
          display: "flex",
          flexDirection: "column",
          gap: 8,
          overflow: "hidden",
        }}
      >
        {/* FinOps Mode Switcher Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div
            className="nous-segmented"
            role="tablist"
            aria-label="Token FinOps 视图模式"
            data-testid="finops-mode-switcher"
            style={{ display: "inline-flex", gap: 2 }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "flow"}
              className="nous-segmented-item"
              data-active={viewMode === "flow" ? "true" : "false"}
              data-finops-mode="flow"
              style={{ fontSize: 11, padding: "2px 8px" }}
              onClick={() => {
                setViewMode("flow");
                setHoverDetail(null);
              }}
            >
              链路归因
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "sankey"}
              className="nous-segmented-item"
              data-active={viewMode === "sankey" ? "true" : "false"}
              data-finops-mode="sankey"
              style={{ fontSize: 11, padding: "2px 8px" }}
              onClick={() => {
                setViewMode("sankey");
                setHoverDetail(null);
              }}
            >
              成本结构桑基
            </button>
          </div>

          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {viewMode === "flow"
              ? `自身 vs 下游子树 · ${metricLabel}`
              : `三层流向 · ${metricLabel}`}
          </span>
        </div>

        {/* Mode 1: Delegation Flow Attribution (L0 -> L1 -> L2 own vs subtree bars) */}
        {viewMode === "flow" ? (
          <div
            data-testid="finops-flow-attribution"
            style={{ display: "flex", flexDirection: "column", gap: 7 }}
          >
            {flowLayout.nodes.map((node) => {
              const isSelected = selectedBotId === node.botId;
              const dimmed = Boolean(activeHighlightBotId && activeHighlightBotId !== node.botId);
              const ownPct = Math.round(node.ownShare * 100);
              const subtreePct = Math.round(node.subtreeShare * 100);
              const ownWidthPct =
                flowLayout.totalValue > 0 && node.ownValue > 0
                  ? Math.max(2, (node.ownValue / flowLayout.totalValue) * 100)
                  : 0;
              const delegatedWidthPct =
                flowLayout.totalValue > 0 && node.delegatedSubtreeValue > 0
                  ? Math.max(2, (node.delegatedSubtreeValue / flowLayout.totalValue) * 100)
                  : 0;
              const clampedDelegatedPct = Math.min(
                Math.max(0, 100 - ownWidthPct),
                delegatedWidthPct,
              );
              const cachePct = Math.round(node.cacheHitRatio * 100);
              const displayLabel = node.isRemote ? `${node.name} (${node.hubLabel ?? "远端"})` : node.name;
              const detailText = node.unsynced
                ? `${displayLabel} (${node.hubLabel ?? "External Hub"}): 远端 Token 暂未同步`
                : formatRichTokenDetail(displayLabel, node.tokens, node.ownValue, ownPct) +
                  (node.delegatedSubtreeValue > 0
                    ? ` · 下游委派 ${formatTokenCompact(node.delegatedSubtreeValue)} (含下游 ${subtreePct}%)`
                    : "");

              return (
                <div
                  key={node.id}
                  role={node.isRemote ? undefined : "button"}
                  tabIndex={node.isRemote ? undefined : 0}
                  data-flow-node-id={node.id}
                  data-flow-depth={node.depth}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => {
                    if (!node.isRemote) onSelectBot(node.botId);
                  }}
                  onKeyDown={(e) => {
                    if (!node.isRemote && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      onSelectBot(node.botId);
                    }
                  }}
                  onMouseEnter={() => {
                    setHoveredBotId(node.botId);
                    setHoverDetail(detailText);
                  }}
                  onMouseLeave={() => {
                    setHoveredBotId(null);
                    setHoverDetail(null);
                  }}
                  style={{
                    marginLeft: Math.min(node.depth * 18, 72),
                    padding: "7px 9px",
                    borderRadius: "var(--radius-sm)",
                    border: isSelected
                      ? `1px solid ${node.color}`
                      : node.isRemote
                        ? "1px dashed color-mix(in srgb, #d97706 52%, var(--border-hairline))"
                        : "1px solid var(--border-hairline)",
                    background: isSelected
                      ? `color-mix(in srgb, ${node.color} 10%, var(--bg-surface))`
                      : "var(--bg-subtle)",
                    boxShadow: isSelected
                      ? `0 0 0 2px color-mix(in srgb, ${node.color} 20%, transparent)`
                      : "none",
                    opacity: dimmed ? 0.5 : 1,
                    cursor: node.isRemote ? "default" : "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    transition: "opacity 140ms ease, border-color 140ms ease, box-shadow 140ms ease",
                  }}
                >
                  {/* Row 1: Depth badge + name + hub badge + own/subtree metrics */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        minWidth: 0,
                        flexWrap: "wrap",
                      }}
                    >
                      {node.depth > 0 && (
                        <span
                          className="mono"
                          style={{ fontSize: 10.5, color: "var(--text-faint)", userSelect: "none" }}
                        >
                          └─
                        </span>
                      )}
                      <span
                        className="mono"
                        style={{
                          fontSize: 10,
                          fontWeight: 650,
                          padding: "1px 5px",
                          borderRadius: 999,
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {`L${node.depth}`}
                      </span>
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
                          fontSize: 12,
                          fontWeight: 600,
                          color: "var(--text-primary)",
                        }}
                      >
                        {node.name}
                      </span>
                      {node.isRemote && node.hubLabel && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 3,
                            padding: "0 5px",
                            borderRadius: 999,
                            border: "1px dashed color-mix(in srgb, var(--status-warn) 60%, var(--border-strong))",
                            color: "var(--status-warn)",
                            fontSize: 10,
                            fontWeight: 600,
                          }}
                        >
                          <Globe size={9} />
                          <span>{node.hubLabel}</span>
                        </span>
                      )}
                      {node.roundCountFromParent > 0 && (
                        <span
                          className="mono"
                          style={{ fontSize: 10, color: "var(--text-muted)" }}
                        >
                          {`×${node.roundCountFromParent}`}
                        </span>
                      )}
                    </div>

                    <div
                      className="mono"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 11,
                        flexShrink: 0,
                      }}
                    >
                      {node.unsynced ? (
                        <span style={{ color: "var(--text-muted)" }}>待同步远端 Token</span>
                      ) : (
                        <>
                          <span style={{ color: "var(--text-primary)", fontWeight: 650 }}>
                            {`自身 ${formatTokenCompact(node.ownValue)} (${ownPct}%)`}
                          </span>
                          {node.delegatedSubtreeValue > 0 && (
                            <span style={{ color: "var(--text-muted)" }}>
                              {`· 含下游 ${formatTokenCompact(node.subtreeValue)} (${subtreePct}%)`}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Own vs Downstream delegated subtree stacked flow bar */}
                  {!node.unsynced && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <div
                        style={{
                          display: "flex",
                          width: "100%",
                          height: 8,
                          borderRadius: 999,
                          overflow: "hidden",
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                        }}
                        title={detailText}
                      >
                        {ownWidthPct > 0 && (
                          <div
                            style={{
                              width: `${ownWidthPct}%`,
                              height: "100%",
                              background: node.color,
                              transition: "width 180ms ease",
                            }}
                          />
                        )}
                        {clampedDelegatedPct > 0 && (
                          <div
                            style={{
                              width: `${clampedDelegatedPct}%`,
                              height: "100%",
                              background: `repeating-linear-gradient(135deg, color-mix(in srgb, ${node.color} 34%, transparent), color-mix(in srgb, ${node.color} 34%, transparent) 4px, color-mix(in srgb, ${node.color} 14%, transparent) 4px, color-mix(in srgb, ${node.color} 14%, transparent) 8px)`,
                              borderLeft: ownWidthPct > 0 ? "1px solid var(--bg-surface)" : "none",
                              transition: "width 180ms ease",
                            }}
                          />
                        )}
                      </div>
                      <div
                        className="mono"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          fontSize: 10,
                          color: "var(--text-muted)",
                        }}
                      >
                        <span>
                          {`缓存 ${formatTokenCompact(node.tokens.cachedInput)} (${cachePct}%) · 净增 ${formatTokenCompact(node.tokens.uncachedInput)} · 输出 ${formatTokenCompact(node.tokens.output)}`}
                        </span>
                        {node.delegatedSubtreeValue > 0 && (
                          <span>{`下游委派 ${formatTokenCompact(node.delegatedSubtreeValue)}`}</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          /* Mode 2: Polished 3-Layer Cost Structure Sankey SVG */
          <svg
            className="nous-sankey-svg"
            data-testid="finops-sankey-svg"
            viewBox={`0 0 ${sankeyLayout.width} ${sankeyLayout.height}`}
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
              {sankeyLayout.links.map((link) => {
                const isHighlighted = !activeHighlightBotId || activeHighlightBotId === link.botId;
                const isExactSelected = activeHighlightBotId === link.botId;
                const botNode = botNodes.find((b) => b.botId === link.botId);
                const botName = botNode?.label ?? link.botId;
                const bucketLabel = link.bucketKey
                  ? BUCKET_META[link.bucketKey].label
                  : "总量分配";
                const sharePct = (link.shareOfTotal * 100).toFixed(1);
                const cachePct = Math.round((botNode?.cacheHitRatio ?? 0) * 100);
                const detailText = `${botName} → ${bucketLabel}: ${formatTokenCompact(link.value)} (${sharePct}%) · 缓存命中 ${cachePct}%`;

                return (
                  <path
                    key={link.id}
                    d={link.path}
                    fill={link.color}
                    fillOpacity={isExactSelected ? 0.56 : isHighlighted ? 0.34 : 0.1}
                    className="nous-sankey-link"
                    onClick={() => {
                      if (!botNode?.isRemote) onSelectBot(link.botId);
                    }}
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

            {/* Layer 0: Root total node (label strictly LEFT of bar, >= 12px clearance) */}
            {rootNode && (
              <g
                onMouseEnter={() =>
                  setHoverDetail(
                    rootNode.tokens
                      ? formatRichTokenDetail("任务总量", rootNode.tokens, rootNode.value, 100)
                      : `任务总量 (${metricLabel}): ${formatTokenCompact(rootNode.value)}`,
                  )
                }
                onMouseLeave={() => setHoverDetail(null)}
              >
                <rect
                  x={rootNode.x}
                  y={rootNode.y}
                  width={rootNode.width}
                  height={rootNode.height}
                  rx={4}
                  fill={rootNode.color}
                >
                  <title>
                    {`任务总量 (${metricLabel} · 含模型输出): ${rootNode.value.toLocaleString()} · 缓存命中 ${Math.round((rootNode.cacheHitRatio ?? 0) * 100)}%`}
                  </title>
                </rect>
                <text
                  x={rootNode.labelX}
                  y={rootNode.labelY - 10}
                  textAnchor={rootNode.labelAnchor}
                  className="nous-sankey-label-primary"
                  style={{ stroke: "none" }}
                >
                  {metricLabel}
                </text>
                <text
                  x={rootNode.labelX}
                  y={rootNode.labelY + 5}
                  textAnchor={rootNode.labelAnchor}
                  className="nous-sankey-label-mono"
                  style={{ stroke: "none" }}
                >
                  {formatTokenCompact(rootNode.value)}
                </text>
                <text
                  x={rootNode.labelX}
                  y={rootNode.labelY + 18}
                  textAnchor={rootNode.labelAnchor}
                  style={{ fill: "var(--text-muted)", fontSize: 9.5 }}
                >
                  含模型输出
                </text>
              </g>
            )}

            {/* Layer 1: Bot nodes (soft Calm Precision ring on selection — NO thick black stroke; label strictly OUTSIDE bar) */}
            {botNodes.map((node) => {
              const botId = node.botId!;
              const isSelected = selectedBotId === botId;
              const isHovered = hoveredBotId === botId;
              const dimmed = Boolean(activeHighlightBotId && activeHighlightBotId !== botId);
              const sharePct = Math.round(node.share * 100);
              const detailText = node.tokens
                ? formatRichTokenDetail(node.label, node.tokens, node.value, sharePct)
                : `${node.label}: ${formatTokenCompact(node.value)} (${sharePct}%)`;

              return (
                <g
                  key={node.id}
                  role={node.isRemote ? undefined : "button"}
                  tabIndex={node.isRemote ? undefined : 0}
                  className="nous-sankey-node"
                  data-sankey-bot-id={botId}
                  data-selected={isSelected ? "true" : "false"}
                  style={{
                    opacity: dimmed ? 0.52 : 1,
                    cursor: node.isRemote ? "default" : "pointer",
                  }}
                  onClick={() => {
                    if (!node.isRemote) onSelectBot(botId);
                  }}
                  onKeyDown={(e) => {
                    if (!node.isRemote && (e.key === "Enter" || e.key === " ")) {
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
                  {/* Soft Calm Precision selection / hover halo */}
                  {(isSelected || isHovered) && (
                    <rect
                      x={node.x - 3}
                      y={node.y - 3}
                      width={node.width + 6}
                      height={node.height + 6}
                      rx={6}
                      fill={node.color}
                      fillOpacity={isSelected ? 0.2 : 0.12}
                      stroke={node.color}
                      strokeOpacity={isSelected ? 0.55 : 0.35}
                      strokeWidth={1.25}
                      pointerEvents="none"
                    />
                  )}
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={4}
                    fill={node.color}
                  >
                    <title>{`${detailText} (${node.value.toLocaleString()})`}</title>
                  </rect>
                  {/* Subtle backdrop pill keeping label legible over ribbons with zero harsh white text stroke */}
                  <rect
                    x={node.labelBoxX}
                    y={node.labelY - 14}
                    width={node.labelBoxWidth}
                    height={29}
                    rx={5}
                    fill="var(--bg-surface)"
                    fillOpacity={0.9}
                    stroke={isSelected ? node.color : "var(--border-hairline)"}
                    strokeOpacity={isSelected ? 0.45 : 0.65}
                    strokeWidth={0.75}
                    pointerEvents="none"
                  />
                  <text
                    x={node.labelX}
                    y={node.labelY - 2}
                    textAnchor={node.labelAnchor}
                    className="nous-sankey-label-primary"
                    style={{ stroke: "none" }}
                  >
                    {node.shortLabel}
                  </text>
                  <text
                    x={node.labelX}
                    y={node.labelY + 11}
                    textAnchor={node.labelAnchor}
                    className="nous-sankey-label-mono"
                    style={{ stroke: "none" }}
                  >
                    {`${formatTokenCompact(node.value)} · ${sharePct}%`}
                  </text>
                </g>
              );
            })}

            {/* Layer 2: Cost structure bucket nodes (label strictly RIGHT of bar, >= 12px clearance) */}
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
                    rx={4}
                    fill={node.color}
                  >
                    <title>{`${detailText} (${node.value.toLocaleString()})`}</title>
                  </rect>
                  <text
                    x={node.labelX}
                    y={node.labelY - 2}
                    textAnchor={node.labelAnchor}
                    className="nous-sankey-label-primary"
                    style={{ stroke: "none" }}
                  >
                    {node.shortLabel}
                  </text>
                  <text
                    x={node.labelX}
                    y={node.labelY + 11}
                    textAnchor={node.labelAnchor}
                    className="nous-sankey-label-mono"
                    style={{ stroke: "none" }}
                  >
                    {`${formatTokenCompact(node.value)} · ${sharePct}%`}
                  </text>
                </g>
              );
            })}
          </svg>
        )}

        {/* Live hover readout & bucket legend */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingTop: 6,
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
              maxWidth: "100%",
            }}
            title={hoverDetail ?? undefined}
          >
            {hoverDetail ??
              (viewMode === "flow"
                ? "实色段=该 Bot 自身消耗 · 斜纹段=下游委派子树消耗（悬停查看缓存/净新增/输出明细）"
                : metric === "weighted"
                  ? "权重口径（含模型输出）：缓存×0.1 · 净新增×1.0 · 输出×4.0（点击 Bot 节点联动高亮）"
                  : metric === "uncached"
                    ? "净新增口径（含模型输出）：排除缓存读取，聚焦真实新增输入与输出"
                    : "毛输入口径（含模型输出）：完整展示缓存读取 + 净新增输入 + 模型输出")}
          </span>
          {viewMode === "sankey" && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
              {bucketNodes.map((b) => (
                <span
                  key={b.id}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    whiteSpace: "nowrap",
                  }}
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
          )}
        </div>

        {/* Calm footnote when unsynced remote delegations exist */}
        {unsyncedCount > 0 && (
          <div
            data-testid="finops-unsynced-footnote"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "5px 8px",
              borderRadius: "var(--radius-sm)",
              background: "color-mix(in srgb, #f59e0b 7%, var(--bg-subtle))",
              border: "1px dashed color-mix(in srgb, #d97706 45%, var(--border-hairline))",
              fontSize: 11,
              color: "var(--text-secondary)",
            }}
          >
            <Globe size={11} color="var(--status-warn)" style={{ flexShrink: 0 }} />
            <span>
              {`注：另有 ${unsyncedCount} 项跨 Hub 委派暂未同步远端 Token，当前占比仅反映已同步节点`}
            </span>
          </div>
        )}
      </div>

      {/* Synced clickable Bot chips below expanded visualization */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {sankeyLayout.botShares.map((item) => {
          const isSelected = selectedBotId === item.botId;
          const sharePct = Math.round(item.flowShare * 100);
          const displayLabel = item.isRemote ? `${item.name} (${item.hubLabel ?? "远端"})` : item.name;
          return (
            <button
              key={item.botId}
              type="button"
              onClick={() => {
                if (!item.isRemote) onSelectBot(item.botId);
              }}
              onMouseEnter={() => {
                setHoveredBotId(item.botId);
                setHoverDetail(formatRichTokenDetail(displayLabel, item.tokens, item.flowValue, sharePct));
              }}
              onMouseLeave={() => {
                setHoveredBotId(null);
                setHoverDetail(null);
              }}
              title={formatRichTokenDetail(displayLabel, item.tokens, item.flowValue, sharePct)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "3px 8px",
                borderRadius: "var(--radius-sm)",
                border: isSelected
                  ? `1px solid ${item.color}`
                  : item.isRemote
                    ? "1px dashed color-mix(in srgb, #d97706 55%, var(--border-strong))"
                    : "1px solid var(--border-hairline)",
                background: isSelected
                  ? `color-mix(in srgb, ${item.color} 14%, var(--bg-surface))`
                  : "var(--bg-surface)",
                color: "var(--text-primary)",
                fontSize: "var(--font-size-xs)",
                cursor: item.isRemote ? "default" : "pointer",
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
              {item.isRemote && (
                <Globe size={11} color="var(--status-warn)" style={{ flexShrink: 0 }} />
              )}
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
