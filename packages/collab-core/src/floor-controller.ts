import type {
  CollabBoardPost,
  CollabMemberRecord,
  CollabRoomRecord,
} from "@nous/protocol";
import {
  canMemberSeeChannel,
  extractMentions,
  isOwnerMember,
  routePostTargets,
  type RoutePostTargetsResult,
} from "./mention-router.js";

// ---------------------------------------------------------------------------
// Budget & Circuit Breakers
// ---------------------------------------------------------------------------

export type CircuitBreakerKind =
  | "max_bot_turns_since_owner"
  | "token_budget_exceeded"
  | "cost_budget_exceeded";

export interface RoomUsageTotals {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface CircuitBreakerResult {
  allowed: boolean;
  breaker?: CircuitBreakerKind;
  reason?: string;
  usage: RoomUsageTotals;
}

/**
 * Aggregates cumulative token and cost usage across all room members.
 */
export function computeRoomUsageTotals(
  members: readonly CollabMemberRecord[],
): RoomUsageTotals {
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;

  for (const m of members) {
    if (!m.usage) continue;
    inputTokens += m.usage.inputTokens;
    cachedTokens += m.usage.cachedTokens;
    outputTokens += m.usage.outputTokens;
    costUsd += m.usage.costUsd;
  }

  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
  };
}

/**
 * Evaluates hard fail-closed circuit breakers (`maxBotTurnsSinceOwner`, `tokenBudget`, `costBudgetUsd`).
 * Human owner actions always bypass circuit breakers.
 */
export function checkRoomCircuitBreakers(
  room: CollabRoomRecord,
  members: readonly CollabMemberRecord[],
  author?: Pick<CollabMemberRecord, "role" | "runtimeKind">,
): CircuitBreakerResult {
  const usage = computeRoomUsageTotals(members);
  if (author && isOwnerMember(author)) {
    return { allowed: true, usage };
  }

  if (room.botTurnsSinceOwner >= room.config.maxBotTurnsSinceOwner) {
    return {
      allowed: false,
      breaker: "max_bot_turns_since_owner",
      reason: `Reached maxBotTurnsSinceOwner limit (${room.botTurnsSinceOwner}/${room.config.maxBotTurnsSinceOwner})`,
      usage,
    };
  }

  if (
    room.config.tokenBudget !== undefined &&
    usage.totalTokens >= room.config.tokenBudget
  ) {
    return {
      allowed: false,
      breaker: "token_budget_exceeded",
      reason: `Room token budget exceeded (${usage.totalTokens}/${room.config.tokenBudget})`,
      usage,
    };
  }

  if (
    room.config.costBudgetUsd !== undefined &&
    usage.costUsd >= room.config.costBudgetUsd
  ) {
    return {
      allowed: false,
      breaker: "cost_budget_exceeded",
      reason: `Room cost budget exceeded ($${usage.costUsd.toFixed(4)}/$${room.config.costBudgetUsd.toFixed(4)})`,
      usage,
    };
  }

  return { allowed: true, usage };
}

// ---------------------------------------------------------------------------
// Directed Floor Policy
// ---------------------------------------------------------------------------

export interface DirectedFloorInput {
  room: CollabRoomRecord;
  members: readonly CollabMemberRecord[];
  post: CollabBoardPost;
  defaultWakeHandle?: string;
  /**
   * When true (default), an unmentioned `task_report` or `finding` from a non-owner wakes
   * the active coordinator if within `maxAutoHops`. When false, it only flags coordinator visibility.
   */
  wakeCoordinatorOnReport?: boolean;
  allowAll?: boolean;
}

export interface DirectedFloorResult {
  wakeTargets: CollabMemberRecord[];
  wakeTargetHandles: string[];
  routeResult: RoutePostTargetsResult;
  coordinatorVisibilityFlagged: boolean;
  mentionedOwnerHandle?: string;
  blockedByCircuitBreaker?: CircuitBreakerKind;
  reason:
    | "explicit_mentions"
    | "owner_default_coordinator"
    | "report_coordinator_wake"
    | "report_flagged_for_coordinator"
    | "no_wake"
    | "blocked_by_max_auto_hops"
    | "blocked_by_circuit_breaker";
}

export function evaluateDirectedFloor(
  input: DirectedFloorInput,
): DirectedFloorResult {
  const {
    room,
    members,
    post,
    defaultWakeHandle,
    wakeCoordinatorOnReport = true,
    allowAll,
  } = input;

  const author = members.find(
    (m) => m.memberId === post.authorId || m.handle === post.authorHandle,
  );
  const authorIsOwner = author ? isOwnerMember(author) : false;

  const breakerCheck = checkRoomCircuitBreakers(room, members, author);
  const routeResult = routePostTargets({ room, members, post, allowAll });

  if (!breakerCheck.allowed) {
    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      routeResult,
      coordinatorVisibilityFlagged: false,
      blockedByCircuitBreaker: breakerCheck.breaker,
      reason: "blocked_by_circuit_breaker",
    };
  }

  if (routeResult.blockedByMaxAutoHops) {
    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      routeResult,
      coordinatorVisibilityFlagged: false,
      reason: "blocked_by_max_auto_hops",
    };
  }

  const ownerMention = routeResult.targets.find((m) => isOwnerMember(m));
  const agentMentionTargets = routeResult.targets.filter((m) => !isOwnerMember(m));

  if (routeResult.mentions.length > 0) {
    return {
      wakeTargets: agentMentionTargets,
      wakeTargetHandles: agentMentionTargets.map((m) => m.handle),
      routeResult,
      coordinatorVisibilityFlagged: false,
      mentionedOwnerHandle: ownerMention?.handle,
      reason: agentMentionTargets.length > 0 ? "explicit_mentions" : "no_wake",
    };
  }

  // No explicit mentions
  if (authorIsOwner) {
    const coordinator = members.find(
      (m) =>
        m.state !== "killed" &&
        !isOwnerMember(m) &&
        m.role === "coordinator" &&
        canMemberSeeChannel(m, post.channel),
    );
    const configuredDefault = defaultWakeHandle
      ? members.find(
          (m) =>
            m.state !== "killed" &&
            !isOwnerMember(m) &&
            m.handle === defaultWakeHandle.toLowerCase(),
        )
      : undefined;
    const firstActiveAgent = members.find(
      (m) =>
        m.state !== "killed" &&
        !isOwnerMember(m) &&
        canMemberSeeChannel(m, post.channel),
    );

    const chosen = coordinator ?? configuredDefault ?? firstActiveAgent;
    if (chosen) {
      return {
        wakeTargets: [chosen],
        wakeTargetHandles: [chosen.handle],
        routeResult,
        coordinatorVisibilityFlagged: false,
        reason: "owner_default_coordinator",
      };
    }
    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      routeResult,
      coordinatorVisibilityFlagged: false,
      reason: "no_wake",
    };
  }

  // Non-owner post without @mentions
  if (post.kind === "task_report" || post.kind === "finding") {
    const coordinator = members.find(
      (m) =>
        m.state !== "killed" &&
        !isOwnerMember(m) &&
        m.role === "coordinator" &&
        m.memberId !== post.authorId &&
        m.handle !== post.authorHandle,
    );
    if (!coordinator) {
      return {
        wakeTargets: [],
        wakeTargetHandles: [],
        routeResult,
        coordinatorVisibilityFlagged: false,
        reason: "no_wake",
      };
    }

    if (wakeCoordinatorOnReport) {
      return {
        wakeTargets: [coordinator],
        wakeTargetHandles: [coordinator.handle],
        routeResult,
        coordinatorVisibilityFlagged: true,
        reason: "report_coordinator_wake",
      };
    }

    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      routeResult,
      coordinatorVisibilityFlagged: true,
      reason: "report_flagged_for_coordinator",
    };
  }

  return {
    wakeTargets: [],
    wakeTargetHandles: [],
    routeResult,
    coordinatorVisibilityFlagged: false,
    reason: "no_wake",
  };
}

// ---------------------------------------------------------------------------
// Council Floor Policy (Blind -> Reveal/Critique -> Synthesis -> Decided)
// ---------------------------------------------------------------------------

export const COUNCIL_BLIND_INSTRUCTION =
  "Submit an independent, self-contained proposal for this blind round. Peer responses remain hidden until reveal.";

export const COUNCIL_CRITIQUE_INSTRUCTION =
  "All blind proposals have been revealed. Critique concrete differences, blind spots, risks, and trade-offs without repeating points already stated verbatim.";

export const COUNCIL_SYNTHESIS_INSTRUCTION =
  "Synthesize points of consensus, unresolved divergences, and a clear actionable recommendation citing the relevant proposal sequence numbers.";

export interface StartBlindRoundResult {
  room: CollabRoomRecord;
  roundId: string;
  wakeTargets: CollabMemberRecord[];
  participantHandles: string[];
  instruction: string;
}

export function startBlindRound(
  room: CollabRoomRecord,
  members: readonly CollabMemberRecord[],
  params: {
    roundId: string;
    participantHandles: readonly string[];
    nowMs: number;
  },
): StartBlindRoundResult {
  const roundId = params.roundId.trim();
  if (!roundId) {
    throw new Error("Blind roundId must be a non-empty string");
  }

  const byHandle = new Map<string, CollabMemberRecord>();
  for (const m of members) {
    byHandle.set(m.handle.toLowerCase(), m);
  }

  const wakeTargets: CollabMemberRecord[] = [];
  const seen = new Set<string>();

  for (const raw of params.participantHandles) {
    const handle = raw.trim().toLowerCase();
    if (!handle || seen.has(handle)) continue;
    const member = byHandle.get(handle);
    if (!member) {
      throw new Error(`Unknown council participant handle: "${handle}"`);
    }
    if (member.state === "killed") {
      throw new Error(`Cannot include killed member "${handle}" in blind round`);
    }
    if (isOwnerMember(member)) {
      continue;
    }
    seen.add(handle);
    wakeTargets.push(member);
  }

  if (wakeTargets.length === 0) {
    throw new Error("Blind round requires at least one active non-owner participant");
  }

  const nextRoom: CollabRoomRecord = {
    ...room,
    councilStage: "blind",
    activeBlindRoundId: roundId,
    updatedAt: params.nowMs,
  };

  return {
    room: nextRoom,
    roundId,
    wakeTargets,
    participantHandles: wakeTargets.map((m) => m.handle),
    instruction: COUNCIL_BLIND_INSTRUCTION,
  };
}

export interface SubmitBlindPostResult {
  room: CollabRoomRecord;
  post: CollabBoardPost;
  wakeTargets: CollabMemberRecord[];
}

export function submitBlindPost(params: {
  room: CollabRoomRecord;
  author: CollabMemberRecord;
  channel: string;
  kind?: CollabBoardPost["kind"];
  content: string;
  mentions?: readonly string[];
  privateTraceRef?: CollabBoardPost["privateTraceRef"];
  nowMs: number;
}): SubmitBlindPostResult {
  const { room, author, channel, content, nowMs } = params;
  if (room.councilStage !== "blind" || !room.activeBlindRoundId) {
    throw new Error(
      `Cannot submit blind post while councilStage is "${room.councilStage}"`,
    );
  }

  const seq = room.nextSeq;
  const mentions =
    params.mentions && params.mentions.length > 0
      ? Array.from(new Set(params.mentions.map((m) => m.toLowerCase())))
      : extractMentions(content);

  const post: CollabBoardPost = {
    seq,
    roomId: room.id,
    channel,
    authorId: author.memberId,
    authorHandle: author.handle,
    authorDisplayName: author.displayName,
    authorModelBadge: author.model,
    kind: params.kind ?? "finding",
    mentions,
    blindRoundId: room.activeBlindRoundId,
    revealed: false,
    content,
    privateTraceRef: params.privateTraceRef,
    createdAt: nowMs,
  };

  const nextRoom: CollabRoomRecord = {
    ...room,
    nextSeq: seq + 1,
    botTurnsSinceOwner: isOwnerMember(author)
      ? 0
      : room.botTurnsSinceOwner + 1,
    updatedAt: nowMs,
  };

  return {
    room: nextRoom,
    post,
    wakeTargets: [],
  };
}

export interface RevealBlindRoundResult {
  room: CollabRoomRecord;
  blindRoundId: string;
  posts: CollabBoardPost[];
  revealedSeqs: number[];
  wakeTargets: CollabMemberRecord[];
  critiqueInstruction: string;
}

export function revealBlindRound(
  room: CollabRoomRecord,
  members: readonly CollabMemberRecord[],
  posts: readonly CollabBoardPost[],
  params: { roundId?: string; nowMs: number },
): RevealBlindRoundResult {
  const targetRoundId = params.roundId?.trim() || room.activeBlindRoundId;
  if (!targetRoundId) {
    throw new Error("No active blindRoundId to reveal");
  }

  const revealedSeqs: number[] = [];
  const participantAuthorIds = new Set<string>();

  const nextPosts = posts.map((post) => {
    if (post.blindRoundId === targetRoundId && !post.revealed) {
      revealedSeqs.push(post.seq);
      participantAuthorIds.add(post.authorId);
      return { ...post, revealed: true };
    }
    if (post.blindRoundId === targetRoundId) {
      participantAuthorIds.add(post.authorId);
    }
    return post;
  });

  // Wake all active non-owner participants who submitted in this round,
  // or fall back to all active non-owner members if round had no submissions yet.
  const activeNonOwners = members.filter(
    (m) => m.state !== "killed" && !isOwnerMember(m),
  );
  const participating = activeNonOwners.filter((m) =>
    participantAuthorIds.has(m.memberId),
  );
  const wakeTargets = participating.length > 0 ? participating : activeNonOwners;

  const nextRoom: CollabRoomRecord = {
    ...room,
    councilStage: "critique",
    activeBlindRoundId: targetRoundId,
    updatedAt: params.nowMs,
  };

  return {
    room: nextRoom,
    blindRoundId: targetRoundId,
    posts: nextPosts,
    revealedSeqs,
    wakeTargets,
    critiqueInstruction: COUNCIL_CRITIQUE_INSTRUCTION,
  };
}

export interface StartSynthesisResult {
  room: CollabRoomRecord;
  chair: CollabMemberRecord;
  wakeTargets: CollabMemberRecord[];
  synthesisInstruction: string;
}

export function startSynthesis(
  room: CollabRoomRecord,
  members: readonly CollabMemberRecord[],
  params: { chairHandle: string; nowMs: number },
): StartSynthesisResult {
  const handle = params.chairHandle.trim().toLowerCase();
  const chair = members.find((m) => m.handle.toLowerCase() === handle);
  if (!chair) {
    throw new Error(`Unknown synthesis chair handle: "${handle}"`);
  }
  if (chair.state === "killed") {
    throw new Error(`Cannot start synthesis with killed chair "${handle}"`);
  }

  const nextRoom: CollabRoomRecord = {
    ...room,
    councilStage: "synthesis",
    updatedAt: params.nowMs,
  };

  return {
    room: nextRoom,
    chair,
    wakeTargets: isOwnerMember(chair) ? [] : [chair],
    synthesisInstruction: COUNCIL_SYNTHESIS_INSTRUCTION,
  };
}

export function markCouncilDecided(
  room: CollabRoomRecord,
  nowMs: number,
): CollabRoomRecord {
  const nextRoom: CollabRoomRecord = {
    ...room,
    councilStage: "decided",
    updatedAt: nowMs,
  };
  delete nextRoom.activeBlindRoundId;
  return nextRoom;
}

// ---------------------------------------------------------------------------
// Open Floor Policy (Optimistic Commit Gate + Anti-Echo LCS + Spoken Yield)
// ---------------------------------------------------------------------------

const MAX_LCS_NORM_CHARS = 512;

/**
 * Normalizes Latin and CJK text for anti-echo comparison by applying NFKC normalization,
 * lowercasing, and removing whitespace, punctuation, and symbols.
 */
export function normalizeTextForDedup(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

export interface LcsSimilarityResult {
  lcsLength: number;
  ratio: number;
  draftNormLength: number;
  peerNormLength: number;
}

/**
 * Computes exact normalized Longest Common Subsequence length and symmetric similarity ratio
 * (`lcsLength / Math.max(draftNorm.length, peerNorm.length)`) across both CJK and Latin scripts.
 */
export function computeNormalizedLcsRatio(
  draft: string,
  peerText: string,
): LcsSimilarityResult {
  const aFull = normalizeTextForDedup(draft);
  const bFull = normalizeTextForDedup(peerText);

  // Split by Unicode code points so surrogate pairs are never cleaved.
  const a = Array.from(aFull).slice(0, MAX_LCS_NORM_CHARS);
  const b = Array.from(bFull).slice(0, MAX_LCS_NORM_CHARS);

  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) {
    return {
      lcsLength: 0,
      ratio: 0,
      draftNormLength: m,
      peerNormLength: n,
    };
  }

  // O(min(m, n)) space DP
  const shortArr = m <= n ? a : b;
  const longArr = m <= n ? b : a;
  let prev = new Uint16Array(shortArr.length + 1);
  let curr = new Uint16Array(shortArr.length + 1);

  for (let i = 1; i <= longArr.length; i++) {
    const chLong = longArr[i - 1]!;
    curr[0] = 0;
    for (let j = 1; j <= shortArr.length; j++) {
      if (chLong === shortArr[j - 1]!) {
        curr[j] = prev[j - 1]! + 1;
      } else {
        const up = prev[j]!;
        const left = curr[j - 1]!;
        curr[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const lcsLength = prev[shortArr.length]!;
  const ratio = lcsLength / Math.max(m, n);

  return {
    lcsLength,
    ratio,
    draftNormLength: m,
    peerNormLength: n,
  };
}

/**
 * Computes deterministic Spoken Yield delay (ms) for open-floor fairness.
 * Members who authored the latest board post yield within `[spokenYieldMinMs, spokenYieldMaxMs]`;
 * members who have not spoken most recently receive `0` delay.
 */
export function computeSpokenYieldDelayMs(
  member: Pick<CollabMemberRecord, "lastPostSeq">,
  room: Pick<CollabRoomRecord, "nextSeq" | "config">,
  jitter01 = 0.5,
): number {
  const latestSeq = room.nextSeq - 1;
  if (latestSeq <= 0 || member.lastPostSeq <= 0) {
    return 0;
  }
  if (member.lastPostSeq < latestSeq) {
    return 0;
  }

  const clamped = Number.isFinite(jitter01)
    ? Math.min(1, Math.max(0, jitter01))
    : 0.5;
  const minMs = room.config.spokenYieldMinMs;
  const maxMs = Math.max(minMs, room.config.spokenYieldMaxMs);
  return Math.round(minMs + clamped * (maxMs - minMs));
}

export type OpenCommitGateResult =
  | {
      outcome: "admitted";
    }
  | {
      outcome: "held";
      reason: "stale_seq" | "anti_echo_duplicate";
      missedPosts: CollabBoardPost[];
      retryCount: number;
      duplicateOfSeq?: number;
      lcsLength?: number;
      lcsRatio?: number;
    }
  | {
      outcome: "suppressed";
      reason: "anti_echo_duplicate" | "max_held_retries_exceeded";
      missedPosts?: CollabBoardPost[];
      retryCount?: number;
      duplicateOfSeq?: number;
      lcsLength?: number;
      lcsRatio?: number;
    }
  | {
      outcome: "blocked";
      breaker: CircuitBreakerKind;
      reason: string;
    };

export interface EvaluateOpenCommitGateInput {
  room: CollabRoomRecord;
  members: readonly CollabMemberRecord[];
  posts: readonly CollabBoardPost[];
  authorId: string;
  channel: string;
  content: string;
  seenSeq?: number;
  heldRetryCount?: number;
  /** How to treat anti-echo matches (default `"suppressed"`; can also be `"held"`). */
  duplicateOutcome?: "suppressed" | "held";
  /** How many recent peer posts to compare for anti-echo (default 12). */
  recentPeerWindow?: number;
}

/**
 * Optimistic Commit Gate for `open` floor rooms:
 * 1. Enforces hard circuit breakers (`maxBotTurnsSinceOwner`, `tokenBudget`, `costBudgetUsd`);
 * 2. Detects stale `seenSeq < room.nextSeq - 1` conflicts (`held`, bounded by `maxHeldRetries`);
 * 3. Rejects near-duplicate peer echoes via CJK/Latin normalized LCS ratio.
 */
export function evaluateOpenCommitGate(
  input: EvaluateOpenCommitGateInput,
): OpenCommitGateResult {
  const {
    room,
    members,
    posts,
    authorId,
    channel,
    content,
    seenSeq,
    heldRetryCount = 0,
    duplicateOutcome = "suppressed",
    recentPeerWindow = 12,
  } = input;

  const author = members.find((m) => m.memberId === authorId);
  const authorIsOwner = author ? isOwnerMember(author) : false;

  // Owner posts always pass the commit gate immediately
  if (authorIsOwner) {
    return { outcome: "admitted" };
  }

  // 1. Hard circuit breakers
  const breakerCheck = checkRoomCircuitBreakers(room, members, author);
  if (!breakerCheck.allowed) {
    return {
      outcome: "blocked",
      breaker: breakerCheck.breaker!,
      reason: breakerCheck.reason ?? "Circuit breaker tripped",
    };
  }

  // 2. Stale-sequence optimistic conflict check
  const latestSeq = room.nextSeq - 1;
  if (seenSeq !== undefined && seenSeq < latestSeq) {
    const missedPosts = posts.filter(
      (p) =>
        p.seq > seenSeq &&
        p.revealed &&
        (p.channel === channel ||
          (author ? canMemberSeeChannel(author, p.channel) : false) ||
          (author ? p.mentions.includes(author.handle) : false)),
    );

    if (heldRetryCount >= room.config.maxHeldRetries) {
      return {
        outcome: "suppressed",
        reason: "max_held_retries_exceeded",
        missedPosts,
        retryCount: heldRetryCount,
      };
    }

    return {
      outcome: "held",
      reason: "stale_seq",
      missedPosts,
      retryCount: heldRetryCount + 1,
    };
  }

  // 3. Anti-echo normalized LCS duplicate check against recent peer posts
  const recentPeerPosts = posts
    .filter(
      (p) =>
        p.revealed &&
        p.channel === channel &&
        p.authorId !== authorId &&
        p.kind !== "system" &&
        p.kind !== "stall_nudge",
    )
    .slice(-recentPeerWindow);

  for (let i = recentPeerPosts.length - 1; i >= 0; i--) {
    const peer = recentPeerPosts[i]!;
    const sim = computeNormalizedLcsRatio(content, peer.content);
    if (
      sim.lcsLength >= room.config.dedupMinChars &&
      sim.ratio >= room.config.dedupLcsRatio
    ) {
      if (duplicateOutcome === "held") {
        if (heldRetryCount >= room.config.maxHeldRetries) {
          return {
            outcome: "suppressed",
            reason: "anti_echo_duplicate",
            duplicateOfSeq: peer.seq,
            lcsLength: sim.lcsLength,
            lcsRatio: sim.ratio,
            retryCount: heldRetryCount,
          };
        }
        return {
          outcome: "held",
          reason: "anti_echo_duplicate",
          missedPosts: [peer],
          retryCount: heldRetryCount + 1,
          duplicateOfSeq: peer.seq,
          lcsLength: sim.lcsLength,
          lcsRatio: sim.ratio,
        };
      }
      return {
        outcome: "suppressed",
        reason: "anti_echo_duplicate",
        duplicateOfSeq: peer.seq,
        lcsLength: sim.lcsLength,
        lcsRatio: sim.ratio,
      };
    }
  }

  return { outcome: "admitted" };
}

export interface OpenFloorWakeResult {
  wakeTargets: CollabMemberRecord[];
  wakeTargetHandles: string[];
  spokenYieldByHandle: Record<string, number>;
  routeResult: RoutePostTargetsResult;
  blockedByCircuitBreaker?: CircuitBreakerKind;
}

/**
 * Evaluates wake targets and Spoken Yield delays for an admitted post in `open` mode.
 */
export function evaluateOpenFloor(params: {
  room: CollabRoomRecord;
  members: readonly CollabMemberRecord[];
  post: CollabBoardPost;
  jitter01?: number;
}): OpenFloorWakeResult {
  const { room, members, post, jitter01 = 0.5 } = params;
  const author = members.find(
    (m) => m.memberId === post.authorId || m.handle === post.authorHandle,
  );
  const authorIsOwner = author ? isOwnerMember(author) : false;

  const routeResult = routePostTargets({ room, members, post });
  const breakerCheck = checkRoomCircuitBreakers(room, members, author);

  if (!breakerCheck.allowed) {
    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      spokenYieldByHandle: {},
      routeResult,
      blockedByCircuitBreaker: breakerCheck.breaker,
    };
  }

  if (routeResult.blockedByMaxAutoHops) {
    return {
      wakeTargets: [],
      wakeTargetHandles: [],
      spokenYieldByHandle: {},
      routeResult,
    };
  }

  let wakeTargets: CollabMemberRecord[];
  if (routeResult.mentions.length > 0) {
    wakeTargets = routeResult.targets.filter((m) => !isOwnerMember(m));
  } else {
    // Open floor: broadcast to active non-owner peers visible in channel
    wakeTargets = members.filter(
      (m) =>
        m.state !== "killed" &&
        !isOwnerMember(m) &&
        m.memberId !== post.authorId &&
        m.handle !== post.authorHandle &&
        canMemberSeeChannel(m, post.channel),
    );
  }

  // If non-owner authored without mentions and autoHops would already be maxed, we already returned above.
  // Compute spoken yield delay for each candidate wake target.
  const spokenYieldByHandle: Record<string, number> = {};
  for (const target of wakeTargets) {
    spokenYieldByHandle[target.handle] = authorIsOwner
      ? 0
      : computeSpokenYieldDelayMs(target, room, jitter01);
  }

  return {
    wakeTargets,
    wakeTargetHandles: wakeTargets.map((m) => m.handle),
    spokenYieldByHandle,
    routeResult,
  };
}
