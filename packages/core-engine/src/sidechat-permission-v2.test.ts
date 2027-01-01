import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, GuardrailError } from "./index.js";

describe("SideChat permission inheritance & P0 lifecycle/concurrency fixes (PR 2)", () => {
  const dbs: CoreDatabase[] = [];
  const dirs: string[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) {
      try {
        db.close();
      } catch {
        // ignore double-close errors
      }
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "nous-sidechat-v2-"));
    dirs.push(dir);
    const db = new CoreDatabase(join(dir, "core.db"));
    dbs.push(db);
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(db, bus);
    orch.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = orch.createBot({
      id: "bot-1",
      name: "Builder",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionMode: "full_access",
      homeDir: dir,
    });
    return { dir, db, bus, orch, bot };
  }

  it("dynamically inherits parent permissionMode, monotonically clamps explicit overrides, and blocks escalation or non-owner-locked mutation", () => {
    const { orch, bot } = setup();
    const parent = orch.createSession({
      botId: bot.id,
      title: "Main Session",
      permissionMode: "full_access",
    });

    // Default SideChat has permissionMode: null (inherit) -> resolves to parent's full_access
    const inherited = orch.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Check tests",
    });
    expect(inherited.permissionMode).toBeNull();
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("full_access");
    expect(orch.toSidechatSummary(inherited)).toMatchObject({
      permissionMode: null,
      effectivePermissionMode: "full_access",
      canRun: true,
      sharesParentWorkspace: true,
    });

    // Dynamic inheritance tracks live parent mode changes
    orch.updateSession(parent.id, { permissionMode: "auto_edit" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("auto_edit");
    orch.updateSession(parent.id, { permissionMode: "ask" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("ask");
    orch.updateSession(parent.id, { permissionMode: "read_only" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("read_only");
    expect(orch.toSidechatSummary(inherited).canRun).toBe(false);

    // Restore parent to full_access -> inherited SideChat recovers to full_access
    orch.updateSession(parent.id, { permissionMode: "full_access" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("full_access");

    // Explicit downgrade to auto_edit is monotonically clamped when parent drops below it
    orch.updateSidechat(inherited.id, { permissionMode: "auto_edit" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("auto_edit");
    orch.updateSession(parent.id, { permissionMode: "ask" });
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("ask");

    // Attempting to escalate SideChat above parent's current mode ("ask") throws 403 FORBIDDEN_PERMISSION_ESCALATION
    expect(() => orch.updateSidechat(inherited.id, { permissionMode: "full_access" })).toThrowError(
      GuardrailError,
    );
    try {
      orch.createSidechatSession({ parentSessionId: parent.id, permissionMode: "auto_edit" });
      expect.unreachable("Should reject escalation above parent");
    } catch (err) {
      expect((err as GuardrailError).code).toBe("FORBIDDEN_PERMISSION_ESCALATION");
    }

    // Resetting back to null (inherit) works cleanly
    const reset = orch.updateSidechat(inherited.id, { permissionMode: null });
    expect(reset?.permissionMode).toBeNull();
    expect(orch.getSessionEffectivePermissionMode(inherited.id)).toBe("ask");

    // Non-owner locked parent rejects any mode mutation on its SideChat
    const guestParent = orch.createSession({
      botId: bot.id,
      title: "Guest IM Session",
      ownerLockedReadonly: true,
    });
    const guestSide = orch.createSidechatSession({
      parentSessionId: guestParent.id,
      firstQuestion: "Inspect",
    });
    expect(orch.getSessionEffectivePermissionMode(guestSide.id)).toBe("read_only");
    expect(() => orch.updateSidechat(guestSide.id, { permissionMode: "ask" })).toThrowError(
      GuardrailError,
    );
    expect(() => orch.updateSidechat(guestSide.id, { permissionMode: null })).toThrowError(
      GuardrailError,
    );
  });

  it("P0 #1: parent rollover atomically migrates sidechats and permission resolution follows rolledOverTo", () => {
    const { db, orch, bot } = setup();
    const parent = orch.createSession({
      botId: bot.id,
      title: "Long Session",
      permissionMode: "full_access",
    });
    const side = orch.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Side question",
    });

    // Simulate parent hitting high context usage so submitTurn triggers automatic rollover
    db.db
      .prepare(
        "UPDATE sessions SET turn_count = 40, context_window_tokens = 100000, last_turn_context_tokens = 96000 WHERE id = ?",
      )
      .run(parent.id);
    const rolledTurn = orch.submitTurn({
      callerId: "test",
      requestId: "req-trigger-rollover",
      sessionId: parent.id,
      userPrompt: "Continue in fresh chapter",
    });
    expect(rolledTurn.rolledOverFrom).toBe(parent.id);
    const newParentId = rolledTurn.sessionId;
    expect(newParentId).not.toBe(parent.id);

    // SideChat was atomically migrated to the new parent chapter
    const migratedSide = orch.getSession(side.id)!;
    expect(migratedSide.parentSessionId).toBe(newParentId);
    expect(orch.listSidechats(newParentId).map((s) => s.id)).toEqual([side.id]);
    expect(orch.listSidechats(parent.id)).toHaveLength(0);

    // Updating the new parent's permissionMode immediately governs the migrated SideChat
    orch.updateSession(newParentId, { permissionMode: "ask" });
    expect(orch.getSessionEffectivePermissionMode(side.id)).toBe("ask");

    // Even if a legacy/stale row still pointed at the old rolled-over parent, rolledOverTo is followed!
    db.db
      .prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
      .run(parent.id, side.id);
    expect(orch.getSessionEffectivePermissionMode(side.id)).toBe("ask");
  });

  it("P0 #2: suppresses git.checkpoint on SideChats sharing parent workspace while still checkpointing main sessions", () => {
    const { dir, orch, bot } = setup();
    const parent = orch.createSession({
      botId: bot.id,
      title: "Main Session",
      worktreePath: dir,
      permissionMode: "full_access",
    });
    const side = orch.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Run helper script",
    });

    // Main session turn emits git.checkpoint on done
    const mainTurn = orch.submitTurn({
      callerId: "test",
      requestId: "req-main-done",
      sessionId: parent.id,
      userPrompt: "Edit file",
      cwd: dir,
    });
    // Drain any prior checkpoint outbox first
    orch.claimPendingOutbox("checkpoint", 20);
    orch.ingestTurnEvent({
      sessionId: parent.id,
      runId: mainTurn.runId,
      generation: mainTurn.generation,
      event: { type: "done", finalText: "Done main" },
    });
    const mainOutbox = orch.claimPendingOutbox("checkpoint", 20);
    expect(mainOutbox.some((e) => e.effectType === "git.checkpoint")).toBe(true);

    // SideChat sharing parent's worktree MUST NOT emit git.checkpoint on done!
    const sideTurn = orch.submitTurn({
      callerId: "test",
      requestId: "req-side-done",
      sessionId: side.id,
      userPrompt: "Inspect repo",
      cwd: dir,
    });
    orch.claimPendingOutbox("checkpoint", 20);
    orch.ingestTurnEvent({
      sessionId: side.id,
      runId: sideTurn.runId,
      generation: sideTurn.generation,
      event: { type: "done", finalText: "Done side" },
    });
    const sideOutbox = orch.claimPendingOutbox("checkpoint", 20);
    expect(sideOutbox.some((e) => e.effectType === "git.checkpoint")).toBe(false);
  });

  it("P0 #5: projects edgeKind and parentSessionId in listPendingApprovals and listPendingDecisions", () => {
    const { dir, orch, bot } = setup();
    const parent = orch.createSession({
      botId: bot.id,
      title: "Parent Session",
      worktreePath: dir,
      permissionMode: "ask",
    });
    const side = orch.createSidechatSession({
      parentSessionId: parent.id,
      firstQuestion: "Need approval & decision",
    });

    const sideTurn = orch.submitTurn({
      callerId: "test",
      requestId: "req-side-appr",
      sessionId: side.id,
      userPrompt: "Do something requiring approval",
      cwd: dir,
    });
    orch.recordApprovalRequest({
      approvalId: "appr_side_1",
      sessionId: side.id,
      runId: sideTurn.runId,
      generation: sideTurn.generation,
      source: "acp_permission_request",
      toolName: "Bash",
      summary: "Run migration",
      level: "L2",
      createdAt: Date.now(),
    });
    orch.createDecisionRequest({
      sessionId: side.id,
      title: "Choose strategy",
      question: "A or B?",
      options: [{ label: "A" }, { label: "B" }],
    });

    const approvals = orch.listPendingApprovals(10);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      approvalId: "appr_side_1",
      sessionId: side.id,
      edgeKind: "sidechat",
      parentSessionId: parent.id,
    });

    const decisions = orch.listDecisionRequests({ status: "pending" });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      sessionId: side.id,
      edgeKind: "sidechat",
      parentSessionId: parent.id,
    });
  });
});
