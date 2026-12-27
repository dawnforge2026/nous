/**
 * Shared v0.7.2 Web core utilities:
 * - Cycle-safe rollover chain folding (`foldRolloverChains`)
 * - Protocol-aligned session status metadata (`SESSION_STATUS_META`)
 * - Human-readable durations & relative times (`formatDurationHuman`, `formatRelativeTime`)
 * - Title sanitization & identifier-safe Markdown stripping (`sanitizeSessionTitle`, `stripMarkdownSummary`)
 * - Quick-reply option extraction (`extractQuickReplyOptions`)
 */

import type {
  LiveStepUsage,
  SessionDerivedState,
  TaskTraceResponse,
  TokenQuadrant,
} from "./api.js";

export type SessionStatusValue =
  | "idle"
  | "running"
  | "awaiting_approval"
  | "checkpointing"
  | "paused"
  | "interrupted_unknown"
  | "closed";

export interface SessionStatusMeta {
  status: SessionStatusValue;
  label: string;
  shortLabel: string;
  dotClass: "online" | "running" | "warn" | "offline" | "danger";
  badgeClass: "" | "ui-badge-ok" | "ui-badge-warn" | "ui-badge-danger" | "ui-badge-accent";
  isTerminal: boolean;
  isAttention: boolean;
}

/**
 * Strictly aligned with `@nous/protocol` `SessionStatusSchema`:
 * `idle | running | awaiting_approval | checkpointing | paused | interrupted_unknown | closed`.
 * - `closed` is ALWAYS neutral muted gray (`dotClass: "offline"`, NEVER green!).
 * - `interrupted_unknown` is amber/red danger attention (`dotClass: "danger"`).
 */
export const SESSION_STATUS_META: Record<SessionStatusValue, SessionStatusMeta> = {
  idle: {
    status: "idle",
    label: "空闲",
    shortLabel: "空闲",
    dotClass: "online",
    badgeClass: "ui-badge-ok",
    isTerminal: false,
    isAttention: false,
  },
  running: {
    status: "running",
    label: "执行中",
    shortLabel: "运行",
    dotClass: "running",
    badgeClass: "ui-badge-accent",
    isTerminal: false,
    isAttention: false,
  },
  awaiting_approval: {
    status: "awaiting_approval",
    label: "待审批",
    shortLabel: "待审批",
    dotClass: "warn",
    badgeClass: "ui-badge-warn",
    isTerminal: false,
    isAttention: true,
  },
  checkpointing: {
    status: "checkpointing",
    label: "保存快照中",
    shortLabel: "快照",
    dotClass: "running",
    badgeClass: "ui-badge-accent",
    isTerminal: false,
    isAttention: false,
  },
  paused: {
    status: "paused",
    label: "已暂停",
    shortLabel: "暂停",
    dotClass: "warn",
    badgeClass: "ui-badge-warn",
    isTerminal: false,
    isAttention: false,
  },
  interrupted_unknown: {
    status: "interrupted_unknown",
    label: "异常中断",
    shortLabel: "中断",
    dotClass: "danger",
    badgeClass: "ui-badge-danger",
    isTerminal: false,
    isAttention: true,
  },
  closed: {
    status: "closed",
    label: "已结束",
    shortLabel: "已结束",
    dotClass: "offline",
    badgeClass: "",
    isTerminal: true,
    isAttention: false,
  },
};

export function getSessionStatusMeta(status?: string | null): SessionStatusMeta {
  const key = (status ?? "").trim() as SessionStatusValue;
  if (key in SESSION_STATUS_META) {
    return SESSION_STATUS_META[key];
  }
  return {
    status: "closed",
    label: status?.trim() || "未知",
    shortLabel: status?.trim() || "未知",
    dotClass: "offline",
    badgeClass: "",
    isTerminal: false,
    isAttention: false,
  };
}

export interface SessionDerivedStateMeta {
  state: SessionDerivedState;
  label: string;
  shortLabel: string;
  dotClass: "online" | "running" | "warn" | "info" | "delegation" | "offline" | "danger";
  badgeClass:
    | ""
    | "ui-badge-ok"
    | "ui-badge-warn"
    | "ui-badge-info"
    | "ui-badge-delegation"
    | "ui-badge-danger"
    | "ui-badge-accent";
  showPillInSidebar: boolean;
}

export const SESSION_DERIVED_STATE_META: Record<SessionDerivedState, SessionDerivedStateMeta> = {
  running: {
    state: "running",
    label: "运行中",
    shortLabel: "运行中",
    dotClass: "running",
    badgeClass: "ui-badge-accent",
    showPillInSidebar: true,
  },
  needs_you: {
    state: "needs_you",
    label: "待你处理",
    shortLabel: "待你处理",
    dotClass: "warn",
    badgeClass: "ui-badge-warn",
    showPillInSidebar: true,
  },
  waiting_wakeup: {
    state: "waiting_wakeup",
    label: "等待唤醒",
    shortLabel: "等待唤醒",
    dotClass: "info",
    badgeClass: "ui-badge-info",
    showPillInSidebar: true,
  },
  waiting_delegation: {
    state: "waiting_delegation",
    label: "等待委派",
    shortLabel: "等待委派",
    dotClass: "delegation",
    badgeClass: "ui-badge-delegation",
    showPillInSidebar: true,
  },
  error: {
    state: "error",
    label: "异常",
    shortLabel: "异常",
    dotClass: "danger",
    badgeClass: "ui-badge-danger",
    showPillInSidebar: true,
  },
  idle: {
    state: "idle",
    label: "空闲",
    shortLabel: "空闲",
    dotClass: "online",
    badgeClass: "",
    showPillInSidebar: false,
  },
  closed: {
    state: "closed",
    label: "已结束",
    shortLabel: "已结束",
    dotClass: "offline",
    badgeClass: "",
    showPillInSidebar: false,
  },
};

export function resolveEffectiveDerivedState(session: {
  status?: string | null;
  derivedState?: SessionDerivedState | null;
  pendingWakeupsCount?: number;
  activeDelegationsCount?: number;
  pendingAttentionCount?: number;
}): SessionDerivedState {
  if (session.derivedState && session.derivedState in SESSION_DERIVED_STATE_META) {
    return session.derivedState;
  }
  const st = (session.status ?? "").trim();
  if (st === "closed") return "closed";
  if ((session.pendingAttentionCount ?? 0) > 0 || st === "awaiting_approval") return "needs_you";
  if (st === "running" || st === "checkpointing") return "running";
  if ((session.activeDelegationsCount ?? 0) > 0) return "waiting_delegation";
  if ((session.pendingWakeupsCount ?? 0) > 0) return "waiting_wakeup";
  if (st === "interrupted_unknown") return "error";
  return "idle";
}

export function getSessionDerivedStateMeta(
  sessionOrState:
    | SessionDerivedState
    | {
        status?: string | null;
        derivedState?: SessionDerivedState | null;
        pendingWakeupsCount?: number;
        activeDelegationsCount?: number;
        pendingAttentionCount?: number;
      },
): SessionDerivedStateMeta {
  const state =
    typeof sessionOrState === "string"
      ? sessionOrState
      : resolveEffectiveDerivedState(sessionOrState);
  return SESSION_DERIVED_STATE_META[state] ?? SESSION_DERIVED_STATE_META.idle;
}

export function formatLocalDateTimeCompact(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatLocalTimeHm(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "--:--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatWakeupCountdown(runAtMs: number, nowMs = Date.now()): string {
  const diffMs = Math.max(0, runAtMs - nowMs);
  if (diffMs < 1_000) return "即将触发";
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}秒后`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}分${remSec}秒后` : `${totalMin}分钟后`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hours < 24) {
    return remMin > 0 ? `${hours}小时${remMin}分后` : `${hours}小时后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}天${remHours}小时后` : `${days}天后`;
}

export interface RolloverChainableSession {
  id: string;
  status?: string;
  edgeKind?: string | null;
  parentSessionId?: string | null;
  rolledOverTo?: string | null;
  logicalLaneId?: string | null;
  updatedAt?: number;
  createdAt?: number;
}

export interface FoldedSessionChain<T extends RolloverChainableSession> {
  /** Shared logical lane identifier across all rollover generations (falls back to `rootId`). */
  logicalLaneId: string;
  /** Number of rollovers in this logical lane (`Math.max(0, segments.length - 1)`). */
  rolloverCount: number;
  /** Latest 1-based generation index (`segments.length`). */
  generationIndex: number;
  /** Latest (tail) session segment in the chain (`Sk`). */
  latest: T;
  /** Ordered segments from earliest root `S1` to latest `Sk`. */
  segments: T[];
  /** Number of segments in this logical chain (`segments.length`). */
  segmentCount: number;
  /** Ordered IDs of all segments in this logical chain. */
  allIds: string[];
  /** ID of the first (earliest) segment `S1`. */
  rootId: string;
}

/**
 * Collapses rollover chains `[S1 -> S2 -> ... -> Sk]` into 1 logical session entry:
 * - Groups by explicit `logicalLaneId` first (handles partial/filtered chains cleanly).
 * - Falls back cleanly to `rolledOverTo` pointer traversal for legacy sessions without `logicalLaneId`.
 * - Strictly cycle-safe (handles self-links and arbitrary cycles cleanly).
 * - Preserves the relative order of `latest` sessions from the input array.
 */
export function foldRolloverChains<T extends RolloverChainableSession>(
  sessions: readonly T[],
): FoldedSessionChain<T>[] {
  if (sessions.length === 0) return [];

  const byId = new Map<string, T>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!;
    if (!byId.has(s.id)) {
      byId.set(s.id, s);
      indexById.set(s.id, i);
    }
  }

  const compareChrono = (a: T, b: T): number =>
    (a.createdAt ?? 0) - (b.createdAt ?? 0) ||
    (a.updatedAt ?? 0) - (b.updatedAt ?? 0) ||
    (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0);

  const orderGroupSegments = (members: readonly T[]): T[] => {
    if (members.length <= 1) return [...members];
    const groupById = new Map<string, T>();
    for (const m of members) {
      groupById.set(m.id, m);
    }
    const groupIncoming = new Set<string>();
    for (const m of members) {
      const target = m.rolledOverTo?.trim();
      if (target && target !== m.id && groupById.has(target)) {
        groupIncoming.add(target);
      }
    }

    const visited = new Set<string>();
    const ordered: T[] = [];
    const walkGroup = (start: T) => {
      let curr: T | undefined = start;
      while (curr && !visited.has(curr.id)) {
        visited.add(curr.id);
        ordered.push(curr);
        const nextId = curr.rolledOverTo?.trim();
        if (!nextId || !groupById.has(nextId)) break;
        curr = groupById.get(nextId);
      }
    };

    const roots = members.filter((m) => !groupIncoming.has(m.id)).sort(compareChrono);
    for (const root of roots) {
      walkGroup(root);
    }
    if (visited.size < members.length) {
      const remaining = members.filter((m) => !visited.has(m.id)).sort(compareChrono);
      for (const node of remaining) {
        walkGroup(node);
      }
    }
    return ordered;
  };

  // 1. Resolve explicit `logicalLaneId` memberships and propagate across `rolledOverTo` into unlabelled neighbors.
  //    INVARIANT: `edgeKind === "fork"` sessions ALWAYS start their own independent logical lane
  //    and are NEVER folded into their parent's rollover chain.
  const laneBySessionId = new Map<string, string>();
  for (const s of byId.values()) {
    const lane = s.logicalLaneId?.trim();
    if (s.edgeKind === "fork") {
      const parentId = s.parentSessionId?.trim();
      const laneOwner = lane ? byId.get(lane) : undefined;
      const collidesWithParentLane =
        !lane ||
        (parentId && lane === parentId) ||
        (lane !== s.id && laneOwner !== undefined && laneOwner.edgeKind !== "fork");
      laneBySessionId.set(s.id, collidesWithParentLane ? s.id : lane);
    } else if (lane) {
      laneBySessionId.set(s.id, lane);
    }
  }

  if (laneBySessionId.size > 0 && laneBySessionId.size < byId.size) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of byId.values()) {
        const targetId = s.rolledOverTo?.trim();
        if (!targetId || targetId === s.id || !byId.has(targetId)) continue;
        const target = byId.get(targetId)!;
        if (target.edgeKind === "fork") continue;
        const srcLane = laneBySessionId.get(s.id);
        const dstLane = laneBySessionId.get(targetId);
        if (srcLane && !dstLane) {
          laneBySessionId.set(targetId, srcLane);
          changed = true;
        } else if (!srcLane && dstLane) {
          laneBySessionId.set(s.id, dstLane);
          changed = true;
        }
      }
    }
  }

  const assigned = new Set<string>();
  const chains: Array<{ chain: FoldedSessionChain<T>; orderIndex: number }> = [];

  if (laneBySessionId.size > 0) {
    const laneGroups = new Map<string, T[]>();
    for (const s of byId.values()) {
      const lane = laneBySessionId.get(s.id);
      if (!lane) continue;
      const list = laneGroups.get(lane);
      if (list) {
        list.push(s);
      } else {
        laneGroups.set(lane, [s]);
      }
    }

    for (const [laneId, members] of laneGroups.entries()) {
      const segments = orderGroupSegments(members);
      if (segments.length === 0) continue;
      for (const seg of segments) {
        assigned.add(seg.id);
      }
      const root = segments[0]!;
      const latest = segments[segments.length - 1]!;
      chains.push({
        chain: {
          logicalLaneId: laneId,
          rolloverCount: Math.max(0, segments.length - 1),
          generationIndex: segments.length,
          latest,
          segments,
          segmentCount: segments.length,
          allIds: segments.map((seg) => seg.id),
          rootId: root.id,
        },
        orderIndex: indexById.get(latest.id) ?? Number.MAX_SAFE_INTEGER,
      });
    }
  }

  // 2. Fallback for sessions without `logicalLaneId`: cycle-safe `rolledOverTo` chaining.
  if (assigned.size < byId.size) {
    const unassigned = [...byId.values()].filter((s) => !assigned.has(s.id));
    const unassignedById = new Map<string, T>();
    for (const s of unassigned) {
      unassignedById.set(s.id, s);
    }

    const hasIncoming = new Set<string>();
    for (const s of unassigned) {
      const target = s.rolledOverTo?.trim();
      if (target && target !== s.id && unassignedById.has(target)) {
        hasIncoming.add(target);
      }
    }

    const walkFrom = (start: T) => {
      if (assigned.has(start.id)) return;
      const segments: T[] = [];
      const localVisited = new Set<string>();
      let curr: T | undefined = start;

      while (curr && !localVisited.has(curr.id) && !assigned.has(curr.id)) {
        localVisited.add(curr.id);
        assigned.add(curr.id);
        segments.push(curr);

        const nextId = curr.rolledOverTo?.trim();
        if (!nextId || !unassignedById.has(nextId)) break;
        curr = unassignedById.get(nextId);
      }

      if (segments.length === 0) return;
      const root = segments[0]!;
      const latest = segments[segments.length - 1]!;
      chains.push({
        chain: {
          logicalLaneId: root.id,
          rolloverCount: Math.max(0, segments.length - 1),
          generationIndex: segments.length,
          latest,
          segments,
          segmentCount: segments.length,
          allIds: segments.map((seg) => seg.id),
          rootId: root.id,
        },
        orderIndex: indexById.get(latest.id) ?? Number.MAX_SAFE_INTEGER,
      });
    };

    const roots = unassigned.filter((s) => !hasIncoming.has(s.id)).sort(compareChrono);
    for (const root of roots) {
      walkFrom(root);
    }

    if (assigned.size < byId.size) {
      const remaining = unassigned.filter((s) => !assigned.has(s.id)).sort(compareChrono);
      for (const node of remaining) {
        walkFrom(node);
      }
    }
  }

  chains.sort((a, b) => a.orderIndex - b.orderIndex);
  return chains.map((item) => item.chain);
}

/**
 * Excludes orphaned rollover predecessors (`status === "closed" && Boolean(rolledOverTo)`)
 * whose successor segment is absent from an active session list (e.g. tail archived/deleted),
 * preventing old generations `S1..S(k-1)` from resurrecting as zombie sessions (FE-P1-5).
 */
export function filterActiveFoldedChains<T extends RolloverChainableSession>(
  chains: readonly FoldedSessionChain<T>[],
): FoldedSessionChain<T>[] {
  return chains.filter(
    (chain) => !(chain.latest.status === "closed" && Boolean(chain.latest.rolledOverTo?.trim())),
  );
}

// =========================================================================
// Token Metrics, Rollover Badges, Context Water-Level & Live Trace Overlay
// =========================================================================

export type TokenMetricMode = "gross" | "uncached" | "weighted";

export const TOKEN_METRIC_LABELS: Record<TokenMetricMode, string> = {
  gross: "毛输入",
  uncached: "净新增",
  weighted: "等效成本",
};

export function getTokenMetricValue(tokens: TokenQuadrant, metric: TokenMetricMode): number {
  const raw =
    metric === "gross"
      ? tokens.grossInput
      : metric === "uncached"
        ? tokens.uncachedInput
        : tokens.weightedCostUnits;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * Formats token counts into high-density compact labels (`12.0M`, `399K`, `162K`, `9.0K`, `850`).
 */
export function formatTokenCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m >= 100 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 10_000) {
    const k = Math.round(n / 1_000);
    if (k >= 1000) {
      return `${(n / 1_000_000).toFixed(1)}M`;
    }
    return `${k}K`;
  }
  if (n >= 1_000) {
    const k1 = Math.round((n / 1_000) * 10) / 10;
    return k1 >= 10 ? `${Math.round(k1)}K` : `${k1.toFixed(1)}K`;
  }
  return String(Math.round(n));
}

/**
 * Formats a compact rollover badge (`"↻4"` when `> 0`, `""` when `0`).
 */
export function formatRolloverBadge(rolloverCount: number): string {
  if (!Number.isFinite(rolloverCount) || rolloverCount <= 0) return "";
  return `↻${Math.trunc(rolloverCount)}`;
}

export interface ContextWaterLevel {
  pct: number;
  level: "normal" | "warn" | "critical";
  peak: number;
  window: number;
  unknown: boolean;
}

export interface ContextWaterLevelOptions {
  totalInputTokens?: number | null;
  lastTurnInputTokens?: number | null;
}

const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;

/**
 * Computes single-step context occupancy water-level (`normal` < 65%, `warn` 65..79%, `critical` >= 80%).
 * Returns `unknown: true` for legacy migrated sessions that accumulated historical input tokens
 * (`totalInputTokens > 0` or `lastTurnInputTokens > 0`) without a recorded `peakContextTokens`.
 */
export function computeContextWaterLevel(
  peakContextTokens: number | null | undefined,
  contextWindowTokens: number | null | undefined,
  opts?: ContextWaterLevelOptions,
): ContextWaterLevel {
  const peak =
    typeof peakContextTokens === "number" && Number.isFinite(peakContextTokens) && peakContextTokens > 0
      ? Math.round(peakContextTokens)
      : 0;
  const window =
    typeof contextWindowTokens === "number" &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
      ? Math.round(contextWindowTokens)
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
  const totalIn =
    typeof opts?.totalInputTokens === "number" && Number.isFinite(opts.totalInputTokens)
      ? opts.totalInputTokens
      : 0;
  const lastTurnIn =
    typeof opts?.lastTurnInputTokens === "number" && Number.isFinite(opts.lastTurnInputTokens)
      ? opts.lastTurnInputTokens
      : 0;
  const unknown = peak <= 0 && (totalIn > 0 || lastTurnIn > 0);
  const rawPct = window > 0 ? (peak / window) * 100 : 0;
  const pct = Math.min(100, Math.max(0, Math.round(rawPct)));
  const level: ContextWaterLevel["level"] =
    pct >= 80 ? "critical" : pct >= 65 ? "warn" : "normal";
  return { pct, level, peak, window, unknown };
}

function buildTokenQuadrant(
  inputTokens: number,
  cachedTokens: number,
  outputTokens: number,
): TokenQuadrant {
  const rawIn = Math.max(0, Math.trunc(Number.isFinite(inputTokens) ? inputTokens : 0));
  const cachedInput = Math.max(0, Math.trunc(Number.isFinite(cachedTokens) ? cachedTokens : 0));
  const output = Math.max(0, Math.trunc(Number.isFinite(outputTokens) ? outputTokens : 0));
  const grossInput = cachedInput > rawIn ? rawIn + cachedInput : rawIn;
  const uncachedInput = Math.max(0, grossInput - cachedInput);
  const weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0);
  return {
    grossInput,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits,
  };
}

export function addTokenQuadrants(base: TokenQuadrant, delta: TokenQuadrant): TokenQuadrant {
  const grossInput = Math.max(0, Math.trunc(base.grossInput) + Math.trunc(delta.grossInput));
  const cachedInput = Math.max(0, Math.trunc(base.cachedInput) + Math.trunc(delta.cachedInput));
  const normalizedGross = cachedInput > grossInput ? cachedInput : grossInput;
  const uncachedInput = Math.max(0, normalizedGross - cachedInput);
  const output = Math.max(0, Math.trunc(base.output) + Math.trunc(delta.output));
  const weightedCostUnits = Math.round(uncachedInput * 1.0 + cachedInput * 0.1 + output * 4.0);
  return {
    grossInput: normalizedGross,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits,
  };
}

function tokenQuadrantsEqual(a: TokenQuadrant | undefined, b: TokenQuadrant | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.grossInput === b.grossInput &&
    a.cachedInput === b.cachedInput &&
    a.uncachedInput === b.uncachedInput &&
    a.output === b.output &&
    a.weightedCostUnits === b.weightedCostUnits
  );
}

function sumTokenQuadrants(items: readonly TokenQuadrant[]): TokenQuadrant {
  let grossInput = 0;
  let cachedInput = 0;
  let uncachedInput = 0;
  let output = 0;
  let weightedCostUnits = 0;
  for (const t of items) {
    grossInput += t.grossInput;
    cachedInput += t.cachedInput;
    uncachedInput += t.uncachedInput;
    output += t.output;
    weightedCostUnits += t.weightedCostUnits;
  }
  return {
    grossInput,
    cachedInput,
    uncachedInput,
    output,
    weightedCostUnits,
  };
}

/**
 * Pure immutable overlay merging live WS `step_usage` updates into a fetched `TaskTraceResponse`
 * so running child/root sessions tick up in real time on session, bot, and summary levels.
 * Preserves the immutable `persistedTokens` baseline and overlays `newLiveQuadrant` via
 * `addTokenQuadrants(base, newLiveQuadrant)` so Turn 2+ sessions never freeze or double-count.
 */
export function mergeLiveStepUsageIntoTrace(
  trace: TaskTraceResponse,
  liveBySession: Record<string, LiveStepUsage>,
): TaskTraceResponse {
  const liveKeys = liveBySession ? Object.keys(liveBySession) : [];
  if (liveKeys.length === 0) return trace;

  let anyChanged = false;
  const nextBots = trace.bots.map((bot) => {
    let botChanged = false;
    const nextSessions = bot.sessions.map((sess) => {
      const live = liveBySession[sess.sessionId];
      if (!live || sess.status === "closed") return sess;

      const newLiveQuadrant = buildTokenQuadrant(
        live.inputTokens,
        live.cachedTokens,
        live.outputTokens,
      );
      const liveCtx = Math.max(
        0,
        Math.trunc(Number.isFinite(live.currentContextTokens) ? live.currentContextTokens : 0),
      );

      let baseTokens: TokenQuadrant | undefined = sess.persistedTokens;
      if (!baseTokens) {
        if (!sess.hasLiveUsage) {
          baseTokens = sess.tokens;
        } else if (sess.liveTokens) {
          baseTokens = buildTokenQuadrant(
            Math.max(0, sess.tokens.grossInput - sess.liveTokens.grossInput),
            Math.max(0, sess.tokens.cachedInput - sess.liveTokens.cachedInput),
            Math.max(0, sess.tokens.output - sess.liveTokens.output),
          );
        }
      }

      let nextTokens: TokenQuadrant;
      if (baseTokens) {
        nextTokens = addTokenQuadrants(baseTokens, newLiveQuadrant);
      } else {
        // Legacy fallback when an older Hub already merged unknown live usage into `sess.tokens`
        // without supplying `persistedTokens` or `liveTokens`.
        const mergedCached = Math.max(sess.tokens.cachedInput, newLiveQuadrant.cachedInput);
        const mergedGross = Math.max(sess.tokens.grossInput, newLiveQuadrant.grossInput, mergedCached);
        const mergedOut = Math.max(sess.tokens.output, newLiveQuadrant.output);
        nextTokens = buildTokenQuadrant(mergedGross, mergedCached, mergedOut);
      }

      const nextPeak = Math.max(sess.peakContextTokens, liveCtx);
      const nextStepCount =
        typeof live.stepIndex === "number" &&
        Number.isFinite(live.stepIndex) &&
        live.stepIndex > sess.stepCount
          ? Math.trunc(live.stepIndex)
          : sess.stepCount;

      const changed =
        !sess.hasLiveUsage ||
        !tokenQuadrantsEqual(sess.liveTokens, newLiveQuadrant) ||
        (baseTokens !== undefined && !tokenQuadrantsEqual(sess.persistedTokens, baseTokens)) ||
        nextPeak !== sess.peakContextTokens ||
        nextStepCount !== sess.stepCount ||
        !tokenQuadrantsEqual(nextTokens, sess.tokens);

      if (!changed) return sess;

      botChanged = true;
      anyChanged = true;
      return {
        ...sess,
        ...(baseTokens ? { persistedTokens: baseTokens } : {}),
        liveTokens: newLiveQuadrant,
        tokens: nextTokens,
        peakContextTokens: nextPeak,
        stepCount: nextStepCount,
        hasLiveUsage: true,
      };
    });

    if (!botChanged) return bot;

    const botTokens = sumTokenQuadrants(nextSessions.map((s) => s.tokens));
    const botStepCount = nextSessions.reduce((acc, s) => acc + s.stepCount, 0);
    const latestActive =
      [...nextSessions].reverse().find((s) => s.status !== "closed") ??
      nextSessions[nextSessions.length - 1];
    const botPeak = latestActive ? latestActive.peakContextTokens : bot.peakContextTokens;

    return {
      ...bot,
      tokens: botTokens,
      stepCount: botStepCount,
      peakContextTokens: botPeak,
      sessions: nextSessions,
    };
  });

  if (!anyChanged) return trace;

  const summaryTokens = sumTokenQuadrants(nextBots.map((b) => b.tokens));
  const summaryStepCount = nextBots.reduce((acc, b) => acc + b.stepCount, 0);

  return {
    ...trace,
    summary: {
      ...trace.summary,
      tokens: summaryTokens,
      stepCount: summaryStepCount,
    },
    bots: nextBots,
  };
}

/**
 * Formats durations cleanly for humans (`ms` / `s` / `14m 18s` / `1h 12m`).
 * Eliminates raw unreadable values like `858.1s` or `57060000ms`.
 */
export function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const rounded = Math.round((ms / 1000) * 10) / 10;
    if (rounded >= 60) return "1m";
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/**
 * Formats a timestamp relative to `now` in Chinese.
 * Always returns `"刚刚"` for `< 60s` (NEVER `"0 分钟前"`!).
 */
export function formatRelativeTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "刚刚";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/**
 * Strips Markdown formatting into a clean single-line summary while protecting
 * code identifiers containing underscores (e.g. `snake_case_id`, `nous_bot_delegate`)
 * via word-boundary regex `(?<!\w)_([^_]+)_(?!\w)`.
 */
export function stripMarkdownSummary(md: string, maxChars?: number): string {
  if (!md) return "";
  let s = md.replace(/\r\n/g, "\n");
  // Remove HTML comments and card tags
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<\/?card\b[^>]*>/gi, " ");
  // Remove fenced code delimiters while keeping inner text compact
  s = s.replace(/```[a-zA-Z0-9_+-]*[ \t]*\n?/g, " ");
  // Images and links
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Inline code backticks
  s = s.replace(/`([^`]+)`/g, "$1");
  // Line-level block syntax (headings, blockquotes, list bullets, horizontal rules)
  s = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      if (/^[-*_]{3,}$/.test(l)) return "";
      let prev = "";
      while (prev !== l) {
        prev = l;
        l = l.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/, "");
      }
      // Strip table cell separators cleanly
      if (/^\|[\s:-]+\|$/.test(l)) return "";
      if (l.startsWith("|") && l.endsWith("|")) {
        l = l
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(" · ");
      }
      return l.trim();
    })
    .filter(Boolean)
    .join(" ");

  // Emphasis & strikethrough — word-boundary underscore protection preserves `snake_case_id`!
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/(?<!\w)__([^_]+)__(?!\w)/g, "$1");
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  s = s.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  // Clean remaining stray markdown markers (NOT underscores!)
  s = s.replace(/[`~]+/g, "");
  s = s.replace(/\s+/g, " ").trim();

  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && s.length > maxChars) {
    return `${s.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return s;
}

const BARE_SESSION_ID_RE = /^sess_[a-zA-Z0-9_-]{4,}$/i;
const BRIDGE_XML_TAG_RE =
  /<\/?(?:forwarded_message|card|image|img|file|attachment|mention|at|quote|reply|message|msg|system_instructions|context|metadata|rich_text|post|audio|video|sticker|share_chat|share_user|interactive)\b[^>]*>/gi;

/**
 * Formats a clean human-friendly fallback label for an untitled session without leaking raw `sess_` IDs.
 */
export function formatSessionFallbackTitle(sessionId?: string | null): string {
  const raw = (sessionId ?? "").trim();
  if (!raw) return "未命名会话";
  const shortId = raw.replace(/^sess_/i, "").slice(0, 8);
  return shortId ? `未命名会话 · ${shortId}` : "未命名会话";
}

/**
 * Cleans machine wrapper shells (`<forwarded_message...>`, `<card title="...">`, `<image...>`,
 * `[TIER:*]`, `[turn:...]`, `【来自主人飞书私聊...】`, execution notes, HTML comments, Markdown syntax,
 * and raw `sess_xxxx` identifiers) into a readable single-line session title while preserving
 * `snake_case_id` identifiers.
 */
export function sanitizeSessionTitle(
  raw: string,
  maxChars?: number,
  fallbackSessionId?: string | null,
): string {
  const resolveFallback = () =>
    fallbackSessionId ? formatSessionFallbackTitle(fallbackSessionId) : "";

  if (!raw) return resolveFallback();
  const cardTitleMatch = /<card\b[^>]*\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(raw);
  const fallbackCardTitle = (cardTitleMatch?.[1] ?? cardTitleMatch?.[2] ?? "").trim();

  let s = raw.replace(/\r\n/g, "\n");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<system_instructions\b[^>]*>[\s\S]*?<\/system_instructions>/gi, " ");
  s = s.replace(BRIDGE_XML_TAG_RE, " ");
  // Strip any remaining unclosed truncated bridge XML opening tag at end of snippet (e.g. `<forwarded_message id="...`)
  s = s.replace(/<(?:forwarded_message|card|image|file|attachment|mention|system_instructions)\b[^>\n]*$/gi, " ");
  s = s.replace(/[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*?[）)]/g, " ");
  s = s.replace(/[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*$/g, " ");
  s = s.replace(/\(\s*Execution\s+(?:note|instructions?)\s*[:：][\s\S]*?\)/gi, " ");
  s = s.replace(/(?:^|\n)\s*执行说明\s*[:：][\s\S]*$/g, "");

  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*\[TIER:[^\]]*\]?\s*/i, "");
    s = s.replace(/^\s*\[turn:[^\]]*\]?\s*/i, "");
    s = s.replace(/^\s*\[CHILD_REPORT[^\]]*\]?\s*/i, "");
    s = s.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[From\s+[^\]]+\]\s*[:：]?\s*/i, "");
    s = s.replace(/^\s*sess_[a-zA-Z0-9_-]{4,}\s*[:：\-·]\s*/i, "");
  }
  s = s.replace(/\[(?:TIER|turn):[^\]]*\]/gi, " ");
  s = s.replace(/\[(?:TIER|turn):[^\s\]]*/gi, " ");

  const firstLine = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      let lp = "";
      while (lp !== l) {
        lp = l;
        l = l.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
        l = l.replace(/^(?:消息内容|用户消息|正文)[:：]\s*/, "");
      }
      return stripMarkdownSummary(l);
    })
    .find((line) => line.length > 0 && !BARE_SESSION_ID_RE.test(line));

  let compact = firstLine ?? "";
  if (!compact && fallbackCardTitle) {
    compact = stripMarkdownSummary(fallbackCardTitle);
  }
  if (!compact || BARE_SESSION_ID_RE.test(compact)) {
    return resolveFallback();
  }

  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && compact.length > maxChars) {
    return `${compact.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return compact;
}

export interface ExtractedQuickReplyOptions {
  cleanedMarkdown: string;
  options: string[];
}

const MAX_QUICK_REPLY_OPTION_LENGTH = 80;
const STANDALONE_OPTIONS_LINE_RE = /^\[OPTIONS\s*[:：]\s*([^\]\r\n]+)\]$/i;

/**
 * Extracts `[OPTIONS: A | B | C]` quick-reply directives strictly from the last non-empty
 * standalone line of assistant Markdown (after trimming trailing whitespace).
 * - Ignores anything inside fenced code blocks (both ```` ``` ```` and `~~~`, including unclosed fences).
 * - Ignores directives wrapped in inline backticks (`` `[OPTIONS: ...]` ``) or mixed with prose.
 * - Rejects parsing completely if any individual option exceeds 80 characters.
 */
export function extractQuickReplyOptions(markdown: string): ExtractedQuickReplyOptions {
  if (!markdown || !/\[OPTIONS\s*[:：]/i.test(markdown)) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  const rawLines = markdown.split(/\r?\n/);
  let lastNonEmptyIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (rawLines[i]!.trim().length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }
  if (lastNonEmptyIdx < 0) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  // Track CommonMark fenced code blocks (``` and ~~~, including unclosed fences) up to lastNonEmptyIdx.
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  for (let i = 0; i <= lastNonEmptyIdx; i++) {
    const line = rawLines[i]!;
    if (openFenceChar === null) {
      const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? "";
        const ch = marker[0] as "`" | "~";
        // Per CommonMark, backtick fence info strings cannot contain backticks (else inline code span).
        if (ch === "~" || !info.includes("`")) {
          openFenceChar = ch;
          openFenceLen = marker.length;
          if (i === lastNonEmptyIdx) {
            return { cleanedMarkdown: markdown, options: [] };
          }
          continue;
        }
      }
    } else {
      if (i === lastNonEmptyIdx) {
        return { cleanedMarkdown: markdown, options: [] };
      }
      const closeRe = new RegExp(`^[ \\t]{0,3}${openFenceChar}{${openFenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }

  const lastLineTrimmed = rawLines[lastNonEmptyIdx]!.trim();
  const standaloneMatch = STANDALONE_OPTIONS_LINE_RE.exec(lastLineTrimmed);
  if (!standaloneMatch) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  const candidates = standaloneMatch[1]!
    .split(/[|｜]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (
    candidates.length === 0 ||
    candidates.some((opt) => opt.length > MAX_QUICK_REPLY_OPTION_LENGTH)
  ) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  const collected: string[] = [];
  const seen = new Set<string>();
  for (const opt of candidates) {
    if (!seen.has(opt) && collected.length < 12) {
      seen.add(opt);
      collected.push(opt);
    }
  }
  if (collected.length === 0) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  const cleanedMarkdown = rawLines
    .slice(0, lastNonEmptyIdx)
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();

  return { cleanedMarkdown, options: collected };
}
