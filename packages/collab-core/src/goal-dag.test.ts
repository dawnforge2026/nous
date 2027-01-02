import { describe, expect, it } from "vitest";
import {
  COLLAB_MAX_ACCEPTANCE_CRITERIA,
  COLLAB_MAX_DECISIONS,
  COLLAB_MAX_OPEN_QUESTIONS,
  CollabGoalBlackboardSchema,
  type CollabGoalBlackboard,
} from "@nous/protocol";
import {
  CollabBlackboardCapError,
  CollabCycleError,
  GoalDagEngine,
  appendDecision,
  computeReadyTasks,
  resolveOpenQuestion,
  shouldTransitionToReview,
  updateGoalMetadata,
  upsertOpenQuestion,
  upsertTask,
} from "./goal-dag.js";

function emptyBoard(): CollabGoalBlackboard {
  return CollabGoalBlackboardSchema.parse({});
}

describe("GoalDagEngine", () => {
  it("rejects self-loops, 2-node cycles, and 3-node indirect cycles without mutating blackboard", () => {
    const b0 = emptyBoard();

    // Self-loop
    expect(() =>
      upsertTask(b0, {
        taskId: "a",
        title: "Self",
        dependsOn: ["a"],
        status: "todo",
      }),
    ).toThrow(CollabCycleError);
    expect(b0.tasks).toEqual([]);

    // 2-node cycle: a -> b, then b -> a
    const b1 = upsertTask(b0, {
      taskId: "a",
      title: "A",
      dependsOn: ["b"],
      status: "todo",
    });
    expect(() =>
      upsertTask(b1, {
        taskId: "b",
        title: "B",
        dependsOn: ["a"],
        status: "todo",
      }),
    ).toThrow(CollabCycleError);

    // 3-node cycle: a -> b -> c -> a
    let board = emptyBoard();
    board = upsertTask(board, { taskId: "a", title: "A", dependsOn: [], status: "todo" });
    board = upsertTask(board, { taskId: "b", title: "B", dependsOn: ["a"], status: "todo" });
    board = upsertTask(board, { taskId: "c", title: "C", dependsOn: ["b"], status: "todo" });

    try {
      upsertTask(board, { taskId: "a", title: "A", dependsOn: ["c"], status: "todo" });
      expect.unreachable("Should have thrown CollabCycleError");
    } catch (err) {
      expect(err).toBeInstanceOf(CollabCycleError);
      const cycleErr = err as CollabCycleError;
      expect(cycleErr.code).toBe("COLLAB_TASK_CYCLE");
      expect(cycleErr.taskId).toBe("a");
      expect(cycleErr.cyclePath.length).toBeGreaterThanOrEqual(3);
    }
    // Original board untouched
    expect(board.tasks.find((t) => t.taskId === "a")?.dependsOn).toEqual([]);
  });

  it("allows diamond DAGs and computes ready-task frontier accurately", () => {
    // Diamond: root -> left, root -> right, left + right -> merge
    let board = emptyBoard();
    board = upsertTask(board, { taskId: "root", title: "Root", dependsOn: [], status: "todo" });
    board = upsertTask(board, { taskId: "left", title: "Left", dependsOn: ["root"], status: "todo" });
    board = upsertTask(board, { taskId: "right", title: "Right", dependsOn: ["root"], status: "todo" });
    board = upsertTask(board, {
      taskId: "merge",
      title: "Merge",
      dependsOn: ["left", "right"],
      status: "todo",
    });
    // Task depending on unknown future task is NOT ready
    board = upsertTask(board, {
      taskId: "orphan",
      title: "Orphan",
      dependsOn: ["not_created_yet"],
      status: "todo",
    });

    expect(computeReadyTasks(board).map((t) => t.taskId)).toEqual(["root"]);

    // Complete root -> left and right unlock in parallel
    board = upsertTask(board, { taskId: "root", title: "Root", dependsOn: [], status: "done" });
    expect(computeReadyTasks(board).map((t) => t.taskId)).toEqual(["left", "right"]);

    // Complete left only -> merge still blocked on right
    board = upsertTask(board, { taskId: "left", title: "Left", dependsOn: ["root"], status: "done" });
    expect(computeReadyTasks(board).map((t) => t.taskId)).toEqual(["right"]);

    // Complete right -> merge unlocks
    board = upsertTask(board, { taskId: "right", title: "Right", dependsOn: ["root"], status: "done" });
    expect(computeReadyTasks(board).map((t) => t.taskId)).toEqual(["merge"]);
  });

  it("triggers shouldTransitionToReview only when tasks exist, all terminal, and >= 1 done", () => {
    let board = emptyBoard();
    expect(shouldTransitionToReview(board)).toBe(false);

    board = upsertTask(board, { taskId: "t1", title: "T1", dependsOn: [], status: "failed" });
    board = upsertTask(board, { taskId: "t2", title: "T2", dependsOn: [], status: "cancelled" });
    expect(shouldTransitionToReview(board)).toBe(false);

    board = upsertTask(board, { taskId: "t3", title: "T3", dependsOn: [], status: "running" });
    expect(shouldTransitionToReview(board)).toBe(false);

    board = upsertTask(board, { taskId: "t3", title: "T3", dependsOn: [], status: "done" });
    expect(shouldTransitionToReview(board)).toBe(true);
  });

  it("enforces decision cap (50) and open question cap (30) with FIFO/resolved eviction and reject mode", () => {
    let board = emptyBoard();
    for (let i = 0; i < COLLAB_MAX_DECISIONS; i++) {
      board = appendDecision(board, {
        id: `d_${i}`,
        summary: `Decision ${i}`,
        decidedBy: "owner",
        atSeq: i,
        createdAt: 1000 + i,
      });
    }
    expect(board.decisions).toHaveLength(COLLAB_MAX_DECISIONS);
    expect(board.revision).toBe(COLLAB_MAX_DECISIONS);

    // Reject policy throws
    expect(() =>
      appendDecision(
        board,
        {
          id: "d_overflow",
          summary: "Too many",
          decidedBy: "owner",
          atSeq: 99,
          createdAt: 2000,
        },
        { overflowPolicy: "reject" },
      ),
    ).toThrow(CollabBlackboardCapError);

    // Default FIFO eviction keeps 50 items and drops d_0
    const afterEvict = appendDecision(board, {
      id: "d_50",
      summary: "Decision 50",
      decidedBy: "owner",
      atSeq: 50,
      createdAt: 2001,
    });
    expect(afterEvict.decisions).toHaveLength(COLLAB_MAX_DECISIONS);
    expect(afterEvict.decisions[0]?.id).toBe("d_1");
    expect(afterEvict.decisions[49]?.id).toBe("d_50");

    // Open questions cap (30) prefers evicting oldest resolved first
    let qBoard = emptyBoard();
    for (let i = 0; i < COLLAB_MAX_OPEN_QUESTIONS; i++) {
      qBoard = upsertOpenQuestion(qBoard, {
        id: `q_${i}`,
        question: `Question ${i}?`,
        raisedBy: "alice",
        resolved: false,
      });
    }
    qBoard = resolveOpenQuestion(qBoard, "q_5", 12);
    expect(qBoard.openQuestions.find((q) => q.id === "q_5")?.resolved).toBe(true);
    expect(qBoard.openQuestions.find((q) => q.id === "q_5")?.resolvedAtSeq).toBe(12);

    expect(() =>
      upsertOpenQuestion(
        qBoard,
        { id: "q_30", question: "Overflow?", raisedBy: "bob", resolved: false },
        { overflowPolicy: "reject" },
      ),
    ).toThrow(CollabBlackboardCapError);

    const qAfter = upsertOpenQuestion(qBoard, {
      id: "q_30",
      question: "New question?",
      raisedBy: "bob",
      resolved: false,
    });
    expect(qAfter.openQuestions).toHaveLength(COLLAB_MAX_OPEN_QUESTIONS);
    expect(qAfter.openQuestions.some((q) => q.id === "q_5")).toBe(false);
    expect(qAfter.openQuestions.some((q) => q.id === "q_0")).toBe(true);
    expect(qAfter.openQuestions.some((q) => q.id === "q_30")).toBe(true);
  });

  it("validates acceptanceCriteria cap via updateGoalMetadata and exposes GoalDagEngine facade", () => {
    const b = GoalDagEngine.updateGoalMetadata(emptyBoard(), {
      title: "Goal",
      objective: "Ship Wave 0",
      acceptanceCriteria: ["Tests pass", "Zero OS deps"],
    });
    expect(b.revision).toBe(1);
    expect(b.acceptanceCriteria).toHaveLength(2);

    expect(() =>
      updateGoalMetadata(b, {
        acceptanceCriteria: Array.from(
          { length: COLLAB_MAX_ACCEPTANCE_CRITERIA + 1 },
          (_, i) => `c${i}`,
        ),
      }),
    ).toThrow(CollabBlackboardCapError);
  });
});
