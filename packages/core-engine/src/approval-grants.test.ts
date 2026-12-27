import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreOrchestrator, SCHEMA_VERSION } from "./index.js";

function setupCore() {
  const coreDb = new CoreDatabase(":memory:");
  const orch = new CoreOrchestrator(coreDb);
  orch.upsertNode({
    id: "node-1",
    name: "Node 1",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-key-1",
    capabilities: { acpProviders: ["mock"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    allowedRoots: ["/workspace"],
    status: "online",
  });
  const bot = orch.createBot({
    id: "bot-1",
    name: "DevBot",
    defaultNodeId: "node-1",
    defaultProvider: "mock",
    defaultModel: "mock-m1",
    homeDir: "/workspace",
  });
  return { coreDb, orch, bot };
}

describe("Wave A1: SQLite v19 Approval Grants, Rollover Continuity & Bot Approval Rules", () => {
  it("applies v19 migration idempotently and enforces Hard L2 non-grantability", () => {
    const { coreDb, orch, bot } = setupCore();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
    const verRow = coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(verRow.value).toBe(String(SCHEMA_VERSION));

    const sess = orch.createSession({ botId: bot.id });

    // Soft L2 grant succeeds & upserts cleanly
    const grant = orch.grantApproval({
      scopeKind: "lane",
      scopeId: sess.logicalLaneId,
      botId: bot.id,
      matchedRule: "git_push_feature",
      targetScope: "fix/foo",
      grantedBy: "owner",
    });
    expect(grant.matchedRule).toBe("git_push_feature");
    expect(grant.targetScope).toBe("fix/foo");
    expect(orch.hasMatchingApprovalGrant(sess.id, "git_push_feature", "fix/foo")).toBe(true);
    expect(orch.hasMatchingApprovalGrant(sess.id, "git_push_feature", "feat/other")).toBe(false);

    // Hard L2 rules MUST be rejected with GuardrailError(HARD_L2_GRANT_FORBIDDEN)
    expect(() =>
      orch.grantApproval({
        scopeKind: "lane",
        scopeId: sess.logicalLaneId,
        matchedRule: "privilege_escalation",
        grantedBy: "owner",
      }),
    ).toThrow(expect.objectContaining({ code: "HARD_L2_GRANT_FORBIDDEN" }));
    expect(() =>
      orch.grantApproval({
        scopeKind: "tree",
        scopeId: sess.rootSessionId,
        matchedRule: "git_push_dangerous",
        grantedBy: "owner",
      }),
    ).toThrow(expect.objectContaining({ code: "HARD_L2_GRANT_FORBIDDEN" }));

    // Revocation immediately stops matching
    expect(orch.revokeApprovalGrant(grant.id)).toBe(true);
    expect(orch.hasMatchingApprovalGrant(sess.id, "git_push_feature", "fix/foo")).toBe(false);

    coreDb.close();
  });

  it("persists lane grants across Auto-Rollover, propagates tree grants to delegated children, and ignores allow_session on Hard L2", () => {
    const { coreDb, orch, bot } = setupCore();
    const rootSess = orch.createSession({ botId: bot.id, title: "Root Task" });

    // 1. Soft L2 approval resolved with allow_session -> creates lane grant
    orch.recordApprovalRequest({
      approvalId: "appr-soft-1",
      sessionId: rootSess.id,
      runId: "run-1",
      generation: rootSess.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "rm -rf ./dist",
      matchedRule: "rm_recursive_force",
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:rm_recursive_force",
      createdAt: Date.now(),
    });
    const res1 = orch.resolveApproval({
      approvalId: "appr-soft-1",
      sessionId: rootSess.id,
      decision: "allow_session",
      resolvedBy: "owner",
    });
    expect(res1.grant).toBeDefined();
    expect(res1.grant?.scopeKind).toBe("lane");
    expect(res1.grant?.scopeId).toBe(rootSess.logicalLaneId);

    // Finish the simulated turn cleanly so the session returns to idle before Auto-Rollover
    orch.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: "run-1",
      generation: rootSess.generation,
      event: { type: "done", finalText: "Cleaned ./dist" },
    });

    // 2. Simulate Auto-Rollover (set high context occupancy >= 80% so next turn rolls over!)
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = 190000, context_window_tokens = 200000 WHERE id = ?")
      .run(rootSess.id);
    const turnReceipt = orch.submitTurn({
      callerId: "test",
      requestId: "req-rollover-1",
      sessionId: rootSess.id,
      userPrompt: "Continue after rollover",
    });
    expect(turnReceipt.rolledOverFrom).toBe(rootSess.id);
    const successorId = turnReceipt.sessionId;
    expect(successorId).not.toBe(rootSess.id);
    const successor = orch.getSession(successorId)!;
    expect(successor.logicalLaneId).toBe(rootSess.logicalLaneId);

    // Lane grant MUST survive Auto-Rollover onto successor session!
    expect(orch.hasMatchingApprovalGrant(successor.id, "rm_recursive_force", "*")).toBe(true);

    // 3. Soft L2 approval resolved with allow_tree -> propagates to delegated child session!
    orch.recordApprovalRequest({
      approvalId: "appr-tree-1",
      sessionId: successor.id,
      runId: turnReceipt.runId,
      generation: successor.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "git push origin fix/a1",
      matchedRule: "git_push_feature",
      riskTier: "soft_l2",
      denyAllowSession: false,
      grantScopeHint: "rule:git_push_feature:fix/a1",
      createdAt: Date.now(),
    });
    const treeRes = orch.resolveApproval({
      approvalId: "appr-tree-1",
      sessionId: successor.id,
      decision: "allow_tree",
      resolvedBy: "owner",
    });
    expect(treeRes.grant?.scopeKind).toBe("tree");
    expect(treeRes.grant?.scopeId).toBe(successor.rootSessionId);

    const childSess = orch.createSession({
      botId: bot.id,
      parentSessionId: successor.id,
      title: "Delegated Worker",
    });
    expect(childSess.rootSessionId).toBe(successor.rootSessionId);
    // Child automatically inherits `tree` grant, but NOT parent's `lane`-only grant unless explicitly copied!
    expect(orch.hasMatchingApprovalGrant(childSess.id, "git_push_feature", "fix/a1")).toBe(true);
    expect(orch.hasMatchingApprovalGrant(childSess.id, "rm_recursive_force", "*")).toBe(false);

    // 4. `copyInheritedSoftGrants` strictly intersects owner-approved grants (cannot self-mint!)
    const copied = orch.copyInheritedSoftGrants({
      fromSessionId: successor.id,
      toSessionId: childSess.id,
      requestedRules: ["rm_recursive_force", "windows_rmdir_s", "privilege_escalation"],
      grantedBy: `delegate:${successor.id}`,
    });
    expect(copied.map((g) => g.matchedRule)).toEqual(["rm_recursive_force"]);
    expect(orch.hasMatchingApprovalGrant(childSess.id, "rm_recursive_force", "*")).toBe(true);
    expect(orch.hasMatchingApprovalGrant(childSess.id, "windows_rmdir_s", "*")).toBe(false);
    expect(orch.hasMatchingApprovalGrant(childSess.id, "privilege_escalation", "*")).toBe(false);

    // 5. Hard L2 approval resolved with allow_session MUST NOT persist any grant!
    orch.recordApprovalRequest({
      approvalId: "appr-hard-1",
      sessionId: successor.id,
      runId: turnReceipt.runId,
      generation: successor.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "sudo rm -rf /var/log",
      matchedRule: "privilege_escalation",
      riskTier: "hard_l2",
      denyAllowSession: true,
      createdAt: Date.now(),
    });
    const hardRes = orch.resolveApproval({
      approvalId: "appr-hard-1",
      sessionId: successor.id,
      decision: "allow_session",
      resolvedBy: "owner",
    });
    expect(hardRes.grant).toBeUndefined();
    expect(orch.hasMatchingApprovalGrant(successor.id, "privilege_escalation", "*")).toBe(false);

    // 6. Bot approvalRules rejects Hard L2 downgrade and accepts Soft L2 overrides
    expect(() =>
      orch.updateBot(bot.id, {
        approvalRules: {
          ruleOverrides: { privilege_escalation: "allow_l1" },
        },
      }),
    ).toThrow(expect.objectContaining({ code: "HARD_L2_DOWNGRADE_FORBIDDEN" }));

    const updatedBot = orch.updateBot(bot.id, {
      approvalRules: {
        safeCleanRoots: ["/workspace/.cache"],
        protectedBranchPatterns: ["main", "master", "release/*"],
        ruleOverrides: { git_push_feature: "allow_l1" },
      },
    });
    expect(updatedBot?.approvalRules).toEqual({
      safeCleanRoots: ["/workspace/.cache"],
      protectedBranchPatterns: ["main", "master", "release/*"],
      ruleOverrides: { git_push_feature: "allow_l1" },
    });

    coreDb.close();
  });
});
