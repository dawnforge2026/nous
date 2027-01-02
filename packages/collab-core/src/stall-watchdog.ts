import type {
  CollabBoardPost,
  CollabMemberRecord,
  CollabRoomRecord,
  CollabStallCause,
} from "@nous/protocol";
import { isOwnerMember } from "./mention-router.js";

export interface StallWatchdogState {
  nudgeCount: number;
  lastNudgeAtMs: number | null;
  lastFingerprint: string | null;
  cooldownMs: number;
  escalatedToOwner: boolean;
}

export function createInitialStallWatchdogState(): StallWatchdogState {
  return {
    nudgeCount: 0,
    lastNudgeAtMs: null,
    lastFingerprint: null,
    cooldownMs: 0,
    escalatedToOwner: false,
  };
}

export interface EvaluateRoomStallInput {
  room: CollabRoomRecord;
  members: readonly CollabMemberRecord[];
  posts: readonly CollabBoardPost[];
  nowMs: number;
  state: StallWatchdogState;
}

export interface StallNudgeResult {
  targetHandle: string;
  cause: CollabStallCause;
  citedSeqs: number[];
  message: string;
  nudgeCount: number;
  escalatedToOwner: boolean;
  fingerprint: string;
  state: StallWatchdogState;
}

interface DetectedStall {
  cause: Exclude<CollabStallCause, "owner_attention">;
  targetHandle: string;
  citedSeqs: number[];
  message: string;
}

function isTerminalTaskStatus(status: string): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

function detectRawStall(
  room: CollabRoomRecord,
  members: readonly CollabMemberRecord[],
  posts: readonly CollabBoardPost[],
  nowMs: number,
): DetectedStall | null {
  const nonOwnerActive = members.filter(
    (m) => !isOwnerMember(m) && m.state !== "killed",
  );
  if (nonOwnerActive.length === 0) {
    return null;
  }

  const thresholdMs = room.config.stallThresholdMs;

  // Dormancy rule: if ANY non-owner member is actively working within stallThresholdMs, room is healthy.
  const hasHealthyWorkingMember = nonOwnerActive.some(
    (m) => m.state === "working" && nowMs - m.lastActivityAt < thresholdMs,
  );
  if (hasHealthyWorkingMember) {
    return null;
  }

  const revealedPosts = posts
    .filter((p) => p.revealed)
    .sort((a, b) => a.seq - b.seq);

  // Priority 1: `unanswered_mention` — waiting/idle member was @mentioned at seq > member.lastPostSeq
  // and at least `stallThresholdMs` has elapsed since the mention post.
  for (const member of nonOwnerActive) {
    if (member.state !== "waiting" && member.state !== "idle") continue;
    const pendingMentionPosts = revealedPosts.filter(
      (p) =>
        p.seq > member.lastPostSeq &&
        nowMs - p.createdAt >= thresholdMs &&
        p.authorId !== member.memberId &&
        p.authorHandle !== member.handle &&
        p.mentions.includes(member.handle),
    );
    if (pendingMentionPosts.length > 0) {
      const citedSeqs = pendingMentionPosts.map((p) => p.seq);
      return {
        cause: "unanswered_mention",
        targetHandle: member.handle,
        citedSeqs,
        message: `@${member.handle} has unanswered @mention(s) at seq ${citedSeqs.map((s) => `#${s}`).join(", ")}. Please respond or update your status.`,
      };
    }
  }

  // Priority 2: `orphaned_result` — worker posted finding/task_report after coordinator's lastReadSeq
  // without naming coordinator, and at least `stallThresholdMs` has elapsed since that post.
  const coordinator = nonOwnerActive.find((m) => m.role === "coordinator");
  if (coordinator) {
    const orphanedPosts = revealedPosts.filter(
      (p) =>
        (p.kind === "finding" || p.kind === "task_report") &&
        p.seq > coordinator.lastReadSeq &&
        nowMs - p.createdAt >= thresholdMs &&
        p.authorId !== coordinator.memberId &&
        p.authorHandle !== coordinator.handle &&
        !p.mentions.includes(coordinator.handle),
    );
    if (orphanedPosts.length > 0) {
      const citedSeqs = orphanedPosts.map((p) => p.seq);
      return {
        cause: "orphaned_result",
        targetHandle: coordinator.handle,
        citedSeqs,
        message: `@${coordinator.handle} has unread worker finding/task_report post(s) at seq ${citedSeqs.map((s) => `#${s}`).join(", ")} without an explicit mention. Please review and coordinate next steps.`,
      };
    }
  }

  // Priority 3: `circular_wait` — all active non-owner members are waiting/idle while open todo/running
  // tasks remain AND the room has been inactive for at least `stallThresholdMs`.
  const tasks = room.goal.tasks;
  const openTasks = tasks.filter(
    (t) => t.status === "todo" || t.status === "running",
  );
  const allWaitingOrIdle = nonOwnerActive.every(
    (m) => m.state === "waiting" || m.state === "idle",
  );

  if (allWaitingOrIdle && openTasks.length > 0) {
    let latestActivityAt = room.updatedAt;
    for (const m of nonOwnerActive) {
      if (m.lastActivityAt > latestActivityAt) {
        latestActivityAt = m.lastActivityAt;
      }
    }
    if (revealedPosts.length > 0) {
      const latestPostAt = revealedPosts[revealedPosts.length - 1]!.createdAt;
      if (latestPostAt > latestActivityAt) {
        latestActivityAt = latestPostAt;
      }
    }

    if (nowMs - latestActivityAt >= thresholdMs) {
      const firstOpen = openTasks[0]!;
      const assignee = firstOpen.assigneeHandle
        ? nonOwnerActive.find((m) => m.handle === firstOpen.assigneeHandle)
        : undefined;
      const target = coordinator ?? assignee ?? nonOwnerActive[0]!;
      const lastSeq =
        revealedPosts.length > 0
          ? [revealedPosts[revealedPosts.length - 1]!.seq]
          : [];
      return {
        cause: "circular_wait",
        targetHandle: target.handle,
        citedSeqs: lastSeq,
        message: `All active room members are waiting/idle while ${openTasks.length} task(s) remain open (e.g. "${firstOpen.taskId}"). @${target.handle}, please pick up or reassign next steps.`,
      };
    }
  }

  // Dormancy check: if all tasks are completed/cancelled (and no unanswered mention / orphaned result above),
  // only check timed-out working workers below.
  const allTasksTerminal =
    tasks.length > 0 && tasks.every((t) => isTerminalTaskStatus(t.status));

  // Priority 4: `silent_worker_timeout` — a working member exceeded stallThresholdMs without activity
  const timedOutWorkers = nonOwnerActive
    .filter(
      (m) => m.state === "working" && nowMs - m.lastActivityAt >= thresholdMs,
    )
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt);

  if (timedOutWorkers.length > 0) {
    const stalled = timedOutWorkers[0]!;
    const elapsedSec = Math.floor((nowMs - stalled.lastActivityAt) / 1000);
    const citedSeqs = stalled.lastPostSeq > 0 ? [stalled.lastPostSeq] : [];
    return {
      cause: "silent_worker_timeout",
      targetHandle: stalled.handle,
      citedSeqs,
      message: `@${stalled.handle} has been in "working" state without activity for ${elapsedSec}s (threshold ${Math.floor(thresholdMs / 1000)}s). Please report progress or mark blocked.`,
    };
  }

  if (allTasksTerminal) {
    return null;
  }

  return null;
}

/**
 * Pure 0-LLM deterministic stall detector.
 * Evaluates room state against 4 priority-ordered stall conditions with deduplication,
 * exponential cooldown backoff, and owner escalation after `maxStallNudges`.
 */
export function evaluateRoomStall(
  input: EvaluateRoomStallInput,
): StallNudgeResult | null {
  const { room, members, posts, nowMs, state } = input;

  if (room.status !== "active") {
    return null;
  }

  const detected = detectRawStall(room, members, posts, nowMs);
  if (!detected) {
    return null;
  }

  const fingerprint = `${detected.cause}:${detected.targetHandle}:${detected.citedSeqs.join(",")}`;

  // Suppress repeated identical alerts once already escalated to owner
  if (state.escalatedToOwner && state.lastFingerprint === fingerprint) {
    return null;
  }

  const baseCooldownMs = Math.max(1000, room.config.stallThresholdMs);

  // Enforce cooldown backoff between nudges
  if (state.lastNudgeAtMs !== null) {
    const effectiveCooldown =
      state.cooldownMs > 0 ? state.cooldownMs : baseCooldownMs;
    if (nowMs - state.lastNudgeAtMs < effectiveCooldown) {
      return null;
    }
  }

  const nextNudgeCount = state.nudgeCount + 1;
  const nextCooldownMs =
    state.lastNudgeAtMs === null
      ? baseCooldownMs
      : Math.max(baseCooldownMs, state.cooldownMs * 2);

  // Escalate to owner_attention after `maxStallNudges` worker nudges
  if (state.nudgeCount >= room.config.maxStallNudges) {
    const ownerMember = members.find((m) => isOwnerMember(m));
    const ownerHandle = ownerMember?.handle ?? "owner";
    const escalationMessage = `Room "${room.title}" remains stalled (${detected.cause} on @${detected.targetHandle}) after ${state.nudgeCount} nudge(s). Escalating to @${ownerHandle} for attention.`;
    const nextState: StallWatchdogState = {
      nudgeCount: nextNudgeCount,
      lastNudgeAtMs: nowMs,
      lastFingerprint: fingerprint,
      cooldownMs: nextCooldownMs,
      escalatedToOwner: true,
    };
    return {
      targetHandle: ownerHandle,
      cause: "owner_attention",
      citedSeqs: detected.citedSeqs,
      message: escalationMessage,
      nudgeCount: nextNudgeCount,
      escalatedToOwner: true,
      fingerprint,
      state: nextState,
    };
  }

  const nextState: StallWatchdogState = {
    nudgeCount: nextNudgeCount,
    lastNudgeAtMs: nowMs,
    lastFingerprint: fingerprint,
    cooldownMs: nextCooldownMs,
    escalatedToOwner: false,
  };

  return {
    targetHandle: detected.targetHandle,
    cause: detected.cause,
    citedSeqs: detected.citedSeqs,
    message: detected.message,
    nudgeCount: nextNudgeCount,
    escalatedToOwner: false,
    fingerprint,
    state: nextState,
  };
}

/**
 * Convenience class facade around the pure `evaluateRoomStall` watchdog functions.
 */
export class ZeroLlmStallWatchdog {
  static createInitialState(): StallWatchdogState {
    return createInitialStallWatchdogState();
  }

  static evaluate(input: EvaluateRoomStallInput): StallNudgeResult | null {
    return evaluateRoomStall(input);
  }
}
