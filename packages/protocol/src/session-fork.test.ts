import { describe, expect, it } from "vitest";
import {
  ProviderCapabilitiesSchema,
  RpcMethodSchemas,
  SessionEdgeKindSchema,
  SessionForkRequestSchema,
  SessionForkResponseSchema,
  SessionForkRpcParamsSchema,
  SessionForkRpcResultSchema,
  SessionRecordSchema,
  TaskTraceEdgeSchema,
  WorktreeCloneCowParamsSchema,
  WorktreeCloneCowResultSchema,
  WorktreeRecordSchema,
} from "./index.js";

describe("@nous/protocol Wave 2B session/fork & CoW worktree schemas", () => {
  it("validates fork edge kind, lineage fields, RPC bindings, and fork request/response contracts", () => {
    expect(SessionEdgeKindSchema.parse("fork")).toBe("fork");

    const caps = ProviderCapabilitiesSchema.parse({
      supportsSteer: true,
      supportsEffort: true,
      supportsNativeResume: true,
      supportsToolInterception: true,
      supportsNativeRollback: false,
      supportsMcpOverAcp: true,
      supportsNativeFork: true,
    });
    expect(caps.supportsNativeFork).toBe(true);

    const req = SessionForkRequestSchema.parse({
      atTurn: 2,
      title: "Branch Experiment",
      cloneWorktree: true,
      newBranch: "fork/exp-1",
      includeUncommitted: false,
    });
    expect(req.atTurn).toBe(2);
    expect(req.cloneWorktree).toBe(true);
    expect(req.includeUncommitted).toBe(false);

    const rpcParams = SessionForkRpcParamsSchema.parse({
      provider: "codex",
      cwd: "/workspace/src",
      targetCwd: "/workspace/dst",
      nativeSessionRef: "acp_123",
      atTurn: 3,
      currentTurn: 3,
    });
    expect(rpcParams.provider).toBe("codex");
    expect(RpcMethodSchemas["session.fork"]).toBe(SessionForkRpcParamsSchema);
    expect(RpcMethodSchemas["worktree.clone_cow"]).toBe(WorktreeCloneCowParamsSchema);

    expect(
      SessionForkRpcResultSchema.parse({
        strategy: "native_acp",
        nativeSessionRef: "acp_fork_456",
      }).strategy,
    ).toBe("native_acp");

    const cloneResult = WorktreeCloneCowResultSchema.parse({
      repoPath: "/workspace/repo",
      sourceWorktreePath: "/workspace/wt-a",
      worktreePath: "/workspace/wt-b",
      branch: "fork/wt-b",
      baseRef: "main",
      headOid: "abcdef1234567",
      cowStrategy: "reflink",
      copiedIncludes: [".env.local"],
      materializedMode: "working_tree",
      copiedCheckpoints: 2,
    });
    expect(cloneResult.copiedCheckpoints).toBe(2);

    const now = Date.now();
    const wt = WorktreeRecordSchema.parse({
      id: "wt_2",
      nodeId: "node-1",
      repoPath: "/workspace/repo",
      worktreePath: "/workspace/wt-b",
      branch: "fork/wt-b",
      baseRef: "main",
      cowStrategy: "reflink",
      clonedFromWorktreeId: "wt_1",
      status: "active",
      lastUsedAt: now,
      createdAt: now,
    });
    expect(wt.clonedFromWorktreeId).toBe("wt_1");

    const sess = SessionRecordSchema.parse({
      id: "sess_fork",
      botId: "bot_1",
      nodeId: "node_1",
      parentSessionId: "sess_root",
      rootSessionId: "sess_root",
      edgeKind: "fork",
      logicalLaneId: "sess_fork",
      delegationDepth: 0,
      entityKey: null,
      title: "Root (Fork @ T1)",
      source: null,
      projectId: null,
      workstreamId: null,
      stageTag: null,
      contextMode: "standard",
      worktreeId: wt.id,
      worktreePath: wt.worktreePath,
      branchName: wt.branch,
      provider: "codex",
      model: "gpt-5",
      effort: "medium",
      contextWindowTokens: 272_000,
      lastTurnInputTokens: 100,
      lastTurnContextTokens: 100,
      peakContextTokens: 100,
      nativeSessionRef: null,
      generation: 1,
      status: "idle",
      turnCount: 1,
      stepCount: 0,
      totalInputTokens: 100,
      totalCachedTokens: 0,
      totalOutputTokens: 50,
      continuityBrief: "Forked context",
      rolledOverTo: null,
      forkedFromSessionId: "sess_root",
      forkedAtTurn: 1,
      latestPlan: null,
      effectiveToolGroups: ["core"],
      archived: false,
      pinned: false,
      firstUserPreview: null,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(sess.forkedFromSessionId).toBe("sess_root");
    expect(sess.forkedAtTurn).toBe(1);

    const resp = SessionForkResponseSchema.parse({
      session: sess,
      worktree: wt,
      worktreeInfo: cloneResult,
      strategy: "continuity_brief",
      copiedTurns: 1,
      copiedCheckpoints: 2,
    });
    expect(resp.copiedTurns).toBe(1);

    const forkEdge = TaskTraceEdgeSchema.parse({
      fromBotId: "bot_1",
      toBotId: "bot_1",
      kind: "fork",
      roundCount: 1,
      reportCount: 0,
      rounds: [
        {
          roundIndex: 1,
          sessionId: "sess_fork",
          fromSessionId: "sess_root",
          title: "Forked branch",
          isContinuation: false,
          forkedAtTurn: 1,
          createdAt: now,
          status: "idle",
        },
      ],
    });
    expect(forkEdge.kind).toBe("fork");
    expect(forkEdge.rounds[0]?.forkedAtTurn).toBe(1);
  });
});
