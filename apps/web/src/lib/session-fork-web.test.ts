import { describe, expect, it } from "vitest";
import { computeCollaborationGraphLayout } from "../components/TaskCollaborationGraph.js";
import {
  classifyUserBubbleSource,
  filterDelegationChildSessions,
} from "../components/conversation/helpers.js";
import type { SessionSummary, TaskTraceResponse } from "./api.js";
import { buildForkRequest, canForkSessionAtTurn } from "./rollback-ux.js";
import { foldRolloverChains } from "./rollover-chains.js";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    botId: "bot-1",
    nodeId: "node-1",
    provider: "codex",
    model: "gpt-5",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 100,
    totalCachedTokens: 0,
    totalOutputTokens: 50,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe("Web Cockpit Wave 2B: session/fork UX & rollover chain isolation", () => {
  it("foldRolloverChains NEVER folds edgeKind='fork' sessions into parent rollover chains", () => {
    const p1 = makeSession({
      id: "sess_p1",
      edgeKind: "root",
      logicalLaneId: "sess_p1",
      status: "closed",
      rolledOverTo: "sess_p2",
      createdAt: 1000,
      updatedAt: 2000,
    });
    const p2 = makeSession({
      id: "sess_p2",
      parentSessionId: "sess_p1",
      edgeKind: "rollover",
      logicalLaneId: "sess_p1",
      status: "idle",
      rolledOverTo: null,
      createdAt: 2500,
      updatedAt: 3000,
    });
    const f1 = makeSession({
      id: "sess_f1",
      parentSessionId: "sess_p1",
      edgeKind: "fork",
      logicalLaneId: "sess_f1",
      forkedFromSessionId: "sess_p1",
      forkedAtTurn: 1,
      status: "idle",
      createdAt: 2600,
      updatedAt: 3100,
    });
    // Even a malformed fork missing logicalLaneId or colliding with parent's lane stays separate!
    const fMalformed = makeSession({
      id: "sess_f_malformed",
      parentSessionId: "sess_p1",
      edgeKind: "fork",
      logicalLaneId: "sess_p1",
      forkedFromSessionId: "sess_p1",
      forkedAtTurn: 1,
      status: "idle",
      createdAt: 2700,
      updatedAt: 3200,
    });

    const chains = foldRolloverChains([p2, f1, fMalformed, p1]);
    expect(chains).toHaveLength(3);
    const parentChain = chains.find((c) => c.rootId === "sess_p1")!;
    expect(parentChain.allIds).toEqual(["sess_p1", "sess_p2"]);
    expect(parentChain.rolloverCount).toBe(1);

    const forkChain = chains.find((c) => c.rootId === "sess_f1")!;
    expect(forkChain.allIds).toEqual(["sess_f1"]);
    expect(forkChain.rolloverCount).toBe(0);

    const malformedForkChain = chains.find((c) => c.rootId === "sess_f_malformed")!;
    expect(malformedForkChain.allIds).toEqual(["sess_f_malformed"]);
    expect(malformedForkChain.logicalLaneId).toBe("sess_f_malformed");

    // When a forked session later undergoes its own rollover, it folds strictly into the fork's lane
    const f1Closed = { ...f1, status: "closed", rolledOverTo: "sess_f2" };
    const f2 = makeSession({
      id: "sess_f2",
      parentSessionId: "sess_f1",
      edgeKind: "rollover",
      logicalLaneId: "sess_f1",
      status: "idle",
      createdAt: 4000,
      updatedAt: 4500,
    });
    const chains2 = foldRolloverChains([p1, p2, f1Closed, f2]);
    expect(chains2).toHaveLength(2);
    expect(chains2.find((c) => c.rootId === "sess_p1")?.allIds).toEqual(["sess_p1", "sess_p2"]);
    expect(chains2.find((c) => c.rootId === "sess_f1")?.allIds).toEqual(["sess_f1", "sess_f2"]);
  });

  it("canForkSessionAtTurn & buildForkRequest enforce valid turn bounds and build clean payloads", () => {
    const sess = makeSession({ id: "s1", status: "idle", turnCount: 3 });
    expect(canForkSessionAtTurn({ session: sess, turnIndex: 0 })).toBe(true);
    expect(canForkSessionAtTurn({ session: sess, turnIndex: 2 })).toBe(true);
    expect(canForkSessionAtTurn({ session: sess, turnIndex: 3 })).toBe(true);
    expect(canForkSessionAtTurn({ session: sess, turnIndex: 4 })).toBe(false);
    expect(canForkSessionAtTurn({ session: sess, turnIndex: -1 })).toBe(false);
    expect(canForkSessionAtTurn({ session: { status: "closed", turnCount: 2 }, turnIndex: 1 })).toBe(
      true,
    );
    expect(
      canForkSessionAtTurn({ session: { status: "checkpointing", turnCount: 2 }, turnIndex: 1 }),
    ).toBe(false);

    expect(
      buildForkRequest({
        atTurn: 2,
        title: "  Experiment B  ",
        cloneWorktree: true,
        newBranch: "  fork/exp-b ",
        includeUncommitted: false,
      }),
    ).toEqual({
      atTurn: 2,
      title: "Experiment B",
      cloneWorktree: true,
      newBranch: "fork/exp-b",
      includeUncommitted: false,
    });

    expect(buildForkRequest({ atTurn: 1, cloneWorktree: false, newBranch: "ignored" })).toEqual({
      atTurn: 1,
    });
  });

  it("never mislabels forked sessions as cross-bot delegations in ConversationStage helpers", () => {
    const parent = makeSession({ id: "sess_parent", logicalLaneId: "sess_parent" });
    const forkChild = makeSession({
      id: "sess_fork",
      parentSessionId: "sess_parent",
      edgeKind: "fork",
      logicalLaneId: "sess_fork",
      forkedFromSessionId: "sess_parent",
      forkedAtTurn: 1,
    });
    const delChild = makeSession({
      id: "sess_del",
      parentSessionId: "sess_parent",
      edgeKind: "delegation",
      logicalLaneId: "sess_del",
    });

    const filtered = filterDelegationChildSessions([forkChild, delChild], { session: parent });
    expect(filtered.map((s) => s.id)).toEqual(["sess_del"]);

    const bubble = classifyUserBubbleSource(
      "Investigate bug #42",
      { body: "Investigate bug #42", isWrapped: false },
      forkChild,
      [],
      1,
    );
    expect(bubble.kind).toBe("human");
  });

  it("TaskCollaborationGraph layout computes distinct edges for edge.kind === 'fork'", () => {
    const trace: TaskTraceResponse = {
      rootSessionId: "s_root",
      generatedAt: Date.now(),
      summary: {
        botCount: 1,
        sessionCount: 2,
        delegationCount: 0,
        rolloverCount: 0,
        stepCount: 2,
        llmMs: 500,
        toolMs: 100,
        approvalWaitMs: 0,
        tokens: { grossInput: 500, cachedInput: 0, uncachedInput: 500, output: 200, weightedCostUnits: 1300 },
      },
      bots: [
        {
          botId: "bot-1",
          name: "Coder",
          nodeId: "node-1",
          nodeName: "MacBook",
          status: "idle",
          sessionCount: 2,
          rolloverCount: 0,
          stepCount: 2,
          llmMs: 500,
          toolMs: 100,
          approvalWaitMs: 0,
          peakContextTokens: 500,
          contextWindowTokens: 200000,
          tokens: { grossInput: 500, cachedInput: 0, uncachedInput: 500, output: 200, weightedCostUnits: 1300 },
          sessions: [],
        },
      ],
      edges: [
        {
          fromBotId: "bot-1",
          toBotId: "bot-1",
          kind: "fork",
          roundCount: 1,
          reportCount: 0,
          rounds: [
            {
              roundIndex: 1,
              sessionId: "s_fork",
              fromSessionId: "s_root",
              title: "Experiment Fork",
              isContinuation: false,
              forkedAtTurn: 2,
              createdAt: Date.now(),
              status: "idle",
            },
          ],
        },
      ],
      anomalies: [],
    };

    const layout = computeCollaborationGraphLayout(trace, "expanded", 640);
    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0]!.edge.kind).toBe("fork");
    expect(layout.edges[0]!.edge.rounds[0]?.forkedAtTurn).toBe(2);
    expect(layout.edges[0]!.delegationPath).toContain("M ");
  });
});
