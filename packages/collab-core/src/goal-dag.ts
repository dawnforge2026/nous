import {
  COLLAB_MAX_ACCEPTANCE_CRITERIA,
  COLLAB_MAX_DECISIONS,
  COLLAB_MAX_OPEN_QUESTIONS,
  COLLAB_MAX_TASKS,
  type CollabDecisionRecord,
  type CollabGoalBlackboard,
  type CollabOpenQuestion,
  type CollabTaskNode,
} from "@nous/protocol";

export class CollabCycleError extends Error {
  readonly code = "COLLAB_TASK_CYCLE" as const;
  readonly taskId: string;
  readonly cyclePath: string[];

  constructor(taskId: string, cyclePath: string[]) {
    super(
      `Task dependency cycle detected while upserting "${taskId}": ${cyclePath.join(" -> ")}`,
    );
    this.name = "CollabCycleError";
    this.taskId = taskId;
    this.cyclePath = cyclePath;
  }
}

export class CollabBlackboardCapError extends Error {
  readonly code = "COLLAB_BLACKBOARD_CAP_EXCEEDED" as const;
  readonly field: "acceptanceCriteria" | "decisions" | "openQuestions" | "tasks";
  readonly cap: number;

  constructor(
    field: "acceptanceCriteria" | "decisions" | "openQuestions" | "tasks",
    cap: number,
  ) {
    super(`Blackboard "${field}" limit of ${cap} exceeded`);
    this.name = "CollabBlackboardCapError";
    this.field = field;
    this.cap = cap;
  }
}

/**
 * Runs 3-color DFS over the task dependency graph (`taskId -> dependsOn[]`) and
 * returns the cycle path (e.g. `["a", "b", "a"]`) if any cycle exists, or `null`.
 */
function findDependencyCycle(
  taskMap: ReadonlyMap<string, CollabTaskNode>,
): string[] | null {
  // 0 = unvisited (white), 1 = visiting (gray), 2 = visited (black)
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (nodeId: string): string[] | null => {
    color.set(nodeId, 1);
    stack.push(nodeId);

    const node = taskMap.get(nodeId);
    if (node) {
      for (const depId of node.dependsOn) {
        if (depId === nodeId) {
          return [nodeId, depId];
        }
        const depState = color.get(depId) ?? 0;
        if (depState === 1) {
          const cycleStart = stack.indexOf(depId);
          return [...stack.slice(cycleStart), depId];
        }
        if (depState === 0 && taskMap.has(depId)) {
          const found = dfs(depId);
          if (found) return found;
        }
      }
    }

    stack.pop();
    color.set(nodeId, 2);
    return null;
  };

  for (const taskId of taskMap.keys()) {
    if ((color.get(taskId) ?? 0) === 0) {
      const cycle = dfs(taskId);
      if (cycle) return cycle;
    }
  }

  return null;
}

/**
 * Immutably upserts a task node into the Goal Blackboard with DFS cycle detection.
 * Throws `CollabCycleError` on any self-loop or indirect dependency cycle without mutating input.
 */
export function upsertTask(
  blackboard: CollabGoalBlackboard,
  task: CollabTaskNode,
): CollabGoalBlackboard {
  const dedupedDependsOn = Array.from(new Set(task.dependsOn));
  const normalizedTask: CollabTaskNode = {
    ...task,
    dependsOn: dedupedDependsOn,
  };

  const existingIndex = blackboard.tasks.findIndex(
    (t) => t.taskId === normalizedTask.taskId,
  );
  if (existingIndex === -1 && blackboard.tasks.length >= COLLAB_MAX_TASKS) {
    throw new CollabBlackboardCapError("tasks", COLLAB_MAX_TASKS);
  }

  const nextTasks =
    existingIndex === -1
      ? [...blackboard.tasks, normalizedTask]
      : blackboard.tasks.map((t, idx) =>
          idx === existingIndex ? normalizedTask : t,
        );

  const taskMap = new Map<string, CollabTaskNode>();
  for (const t of nextTasks) {
    taskMap.set(t.taskId, t);
  }

  const cycle = findDependencyCycle(taskMap);
  if (cycle) {
    throw new CollabCycleError(normalizedTask.taskId, cycle);
  }

  return {
    ...blackboard,
    tasks: nextTasks,
    revision: blackboard.revision + 1,
  };
}

/**
 * Returns all `todo` tasks whose `dependsOn` entries all exist in the blackboard and are `done`.
 */
export function computeReadyTasks(
  blackboard: CollabGoalBlackboard,
): CollabTaskNode[] {
  const statusById = new Map<string, CollabTaskNode["status"]>();
  for (const t of blackboard.tasks) {
    statusById.set(t.taskId, t.status);
  }

  return blackboard.tasks.filter((task) => {
    if (task.status !== "todo") return false;
    return task.dependsOn.every((depId) => statusById.get(depId) === "done");
  });
}

/**
 * Returns true when `tasks.length > 0`, every task is in a terminal state
 * (`done` | `failed` | `cancelled`), and at least one task is `done`.
 */
export function shouldTransitionToReview(
  blackboard: CollabGoalBlackboard,
): boolean {
  if (blackboard.tasks.length === 0) {
    return false;
  }

  let hasDone = false;
  for (const task of blackboard.tasks) {
    if (task.status === "done") {
      hasDone = true;
    } else if (task.status !== "failed" && task.status !== "cancelled") {
      return false;
    }
  }
  return hasDone;
}

export interface AppendDecisionOptions {
  /**
   * Overflow policy when `decisions.length >= 50`.
   * - `"evict_oldest"` (default): FIFO eviction of the oldest decision so long-running rooms stay bounded.
   * - `"reject"`: throws `CollabBlackboardCapError`.
   */
  overflowPolicy?: "evict_oldest" | "reject";
}

/**
 * Immutably appends a decision to the Goal Blackboard, enforcing the 50-item cap
 * (default FIFO eviction of the oldest decision; opt-in `"reject"` throws `CollabBlackboardCapError`)
 * and incrementing `blackboard.revision`.
 */
export function appendDecision(
  blackboard: CollabGoalBlackboard,
  decision: CollabDecisionRecord,
  options?: AppendDecisionOptions,
): CollabGoalBlackboard {
  const policy = options?.overflowPolicy ?? "evict_oldest";
  let nextDecisions: CollabDecisionRecord[];

  if (blackboard.decisions.length >= COLLAB_MAX_DECISIONS) {
    if (policy === "reject") {
      throw new CollabBlackboardCapError("decisions", COLLAB_MAX_DECISIONS);
    }
    nextDecisions = [
      ...blackboard.decisions.slice(
        blackboard.decisions.length - COLLAB_MAX_DECISIONS + 1,
      ),
      decision,
    ];
  } else {
    nextDecisions = [...blackboard.decisions, decision];
  }

  return {
    ...blackboard,
    decisions: nextDecisions,
    revision: blackboard.revision + 1,
  };
}

export interface UpsertOpenQuestionOptions {
  /**
   * Overflow policy when inserting a new question at the 30-item cap.
   * - `"evict_oldest_resolved"` (default): evicts the oldest resolved question first, else oldest question (FIFO).
   * - `"evict_oldest"`: FIFO eviction of the oldest question.
   * - `"reject"`: throws `CollabBlackboardCapError`.
   */
  overflowPolicy?: "evict_oldest_resolved" | "evict_oldest" | "reject";
}

/**
 * Immutably inserts or updates an open question on the Goal Blackboard, enforcing the 30-item cap
 * and incrementing `blackboard.revision`.
 */
export function upsertOpenQuestion(
  blackboard: CollabGoalBlackboard,
  question: CollabOpenQuestion,
  options?: UpsertOpenQuestionOptions,
): CollabGoalBlackboard {
  const existingIdx = blackboard.openQuestions.findIndex(
    (q) => q.id === question.id,
  );
  if (existingIdx !== -1) {
    return {
      ...blackboard,
      openQuestions: blackboard.openQuestions.map((q, idx) =>
        idx === existingIdx ? question : q,
      ),
      revision: blackboard.revision + 1,
    };
  }

  const policy = options?.overflowPolicy ?? "evict_oldest_resolved";
  let baseQuestions = blackboard.openQuestions;

  if (baseQuestions.length >= COLLAB_MAX_OPEN_QUESTIONS) {
    if (policy === "reject") {
      throw new CollabBlackboardCapError(
        "openQuestions",
        COLLAB_MAX_OPEN_QUESTIONS,
      );
    }
    if (policy === "evict_oldest_resolved") {
      const resolvedIdx = baseQuestions.findIndex((q) => q.resolved);
      if (resolvedIdx !== -1) {
        baseQuestions = [
          ...baseQuestions.slice(0, resolvedIdx),
          ...baseQuestions.slice(resolvedIdx + 1),
        ];
      } else {
        baseQuestions = baseQuestions.slice(1);
      }
    } else {
      baseQuestions = baseQuestions.slice(1);
    }
  }

  return {
    ...blackboard,
    openQuestions: [...baseQuestions, question],
    revision: blackboard.revision + 1,
  };
}

/**
 * Marks an existing open question as resolved and bumps `blackboard.revision`.
 */
export function resolveOpenQuestion(
  blackboard: CollabGoalBlackboard,
  questionId: string,
  resolvedAtSeq?: number,
): CollabGoalBlackboard {
  const idx = blackboard.openQuestions.findIndex((q) => q.id === questionId);
  if (idx === -1) {
    return blackboard;
  }

  return {
    ...blackboard,
    openQuestions: blackboard.openQuestions.map((q, i) =>
      i === idx
        ? {
            ...q,
            resolved: true,
            ...(resolvedAtSeq !== undefined ? { resolvedAtSeq } : {}),
          }
        : q,
    ),
    revision: blackboard.revision + 1,
  };
}

/**
 * Updates top-level goal metadata (`title`, `objective`, `acceptanceCriteria`)
 * enforcing the 20-item acceptanceCriteria cap and incrementing `blackboard.revision`.
 */
export function updateGoalMetadata(
  blackboard: CollabGoalBlackboard,
  patch: {
    title?: string;
    objective?: string;
    acceptanceCriteria?: string[];
  },
): CollabGoalBlackboard {
  if (
    patch.acceptanceCriteria &&
    patch.acceptanceCriteria.length > COLLAB_MAX_ACCEPTANCE_CRITERIA
  ) {
    throw new CollabBlackboardCapError(
      "acceptanceCriteria",
      COLLAB_MAX_ACCEPTANCE_CRITERIA,
    );
  }

  return {
    ...blackboard,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
    ...(patch.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: [...patch.acceptanceCriteria] }
      : {}),
    revision: blackboard.revision + 1,
  };
}

/**
 * Convenience namespace class collecting all Goal Blackboard & Task DAG operations.
 */
export class GoalDagEngine {
  static upsertTask = upsertTask;
  static computeReadyTasks = computeReadyTasks;
  static shouldTransitionToReview = shouldTransitionToReview;
  static appendDecision = appendDecision;
  static upsertOpenQuestion = upsertOpenQuestion;
  static resolveOpenQuestion = resolveOpenQuestion;
  static updateGoalMetadata = updateGoalMetadata;
}
