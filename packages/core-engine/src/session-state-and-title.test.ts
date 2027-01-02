import { describe, expect, it } from "vitest";
import {
  cleanSessionPreviewText,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  computeSessionDerivedState,
  deriveGoalSessionTitle,
  deriveTitleFromContinuityBrief,
  deriveTitleFromPlanSnapshot,
  isWeakOrCasualSessionTitle,
  sanitizeSessionTitle,
} from "./index.js";
import { formatSessionPreviewText } from "./orchestrator/helpers.js";

function setupOrchestrator() {
  const coreDb = new CoreDatabase(":memory:");
  const eventBus = new CoreEventBus();
  const orch = new CoreOrchestrator(coreDb, eventBus);
  orch.upsertNode({
    id: "node-1",
    name: "dev-node",
    platform: "linux",
    arch: "x64",
    publicKey: "pk-test",
    capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
    status: "online",
  });
  const bot = orch.createBot({
    name: "worker-bot",
    defaultNodeId: "node-1",
    defaultProvider: "mock-acp",
    defaultModel: "mock-model",
    homeDir: "/tmp/worker-bot",
  });
  return { coreDb, eventBus, orch, bot };
}

describe("Wave A3: Derived Session State, Rollover Plan Continuity & Auto-Evolving Titles", () => {
  it("enforces exact derivedState precedence: closed > needs_you > running > waiting_delegation > waiting_wakeup > error > idle", () => {
    const base = {
      status: "idle" as const,
      pendingApprovalsCount: 0,
      pendingDecisionsCount: 0,
      pendingTakeoversCount: 0,
      activeDelegationsCount: 0,
      pendingWakeupsCount: 0,
      nextWakeupAt: null,
      hasUnresolvedError: false,
    };

    expect(computeSessionDerivedState(base).derivedState).toBe("idle");

    expect(
      computeSessionDerivedState({ ...base, hasUnresolvedError: true }).derivedState,
    ).toBe("error");

    expect(
      computeSessionDerivedState({
        ...base,
        hasUnresolvedError: true,
        pendingWakeupsCount: 1,
        nextWakeupAt: 1_900_000_000_000,
      }),
    ).toMatchObject({
      derivedState: "waiting_wakeup",
      pendingWakeupsCount: 1,
      nextWakeupAt: 1_900_000_000_000,
    });

    expect(
      computeSessionDerivedState({
        ...base,
        hasUnresolvedError: true,
        pendingWakeupsCount: 2,
        nextWakeupAt: 1_900_000_000_000,
        activeDelegationsCount: 1,
      }).derivedState,
    ).toBe("waiting_delegation");

    expect(
      computeSessionDerivedState({
        ...base,
        status: "running",
        activeDelegationsCount: 2,
        pendingWakeupsCount: 1,
        nextWakeupAt: 1_900_000_000_000,
      }).derivedState,
    ).toBe("running");

    expect(
      computeSessionDerivedState({
        ...base,
        status: "running",
        pendingDecisionsCount: 1,
        activeDelegationsCount: 2,
        pendingWakeupsCount: 1,
        nextWakeupAt: 1_900_000_000_000,
      }),
    ).toMatchObject({
      derivedState: "needs_you",
      pendingAttentionCount: 1,
    });

    expect(
      computeSessionDerivedState({
        ...base,
        status: "closed",
        pendingApprovalsCount: 1,
        pendingDecisionsCount: 1,
        activeDelegationsCount: 1,
        pendingWakeupsCount: 1,
        nextWakeupAt: 1_900_000_000_000,
      }).derivedState,
    ).toBe("closed");
  });

  it("computes derived state in DB with rollover chain wakeup inheritance and child attention propagation", () => {
    const { coreDb, orch, bot } = setupOrchestrator();

    // 1. Root session with wakeup -> waiting_wakeup
    const s1 = orch.createSession({ botId: bot.id });
    const runAt = Date.now() + 120_000;
    const wkp = orch.createCronJob({
      name: "Check build",
      scheduleMode: "once",
      runAt,
      sessionId: s1.id,
      botId: bot.id,
      prompt: "Check CI status",
    });

    const listed1 = orch.listSessions();
    const s1Summary = listed1.find((s) => s.id === s1.id)!;
    expect(s1Summary.derivedState).toBe("waiting_wakeup");
    expect(s1Summary.pendingWakeupsCount).toBe(1);
    expect(s1Summary.nextWakeupAt).toBe(runAt);

    // 2. Rollover S1 -> S2: S1 becomes closed, S2 inherits S1's active wakeup across rollover chain!
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(s1.id);
    const turnRes = orch.submitTurn({
      callerId: "test",
      requestId: "req-rollover-1",
      sessionId: s1.id,
      userPrompt: "Continue next phase",
    });
    expect(turnRes.rolledOverFrom).toBe(s1.id);
    const s2Id = turnRes.sessionId;

    // Complete S2's turn so S2 returns to idle status -> should reflect waiting_wakeup from S1's wakeup
    orch.ingestTurnEvent({
      sessionId: s2Id,
      runId: turnRes.runId,
      generation: turnRes.generation,
      event: { type: "done", finalText: "Waiting for CI timer." },
    });

    const afterRollover = orch.listSessions();
    const s1After = afterRollover.find((s) => s.id === s1.id)!;
    const s2After = afterRollover.find((s) => s.id === s2Id)!;
    expect(s1After.derivedState).toBe("closed");
    expect(s2After.derivedState).toBe("waiting_wakeup");
    expect(s2After.pendingWakeupsCount).toBe(1);
    expect(s2After.nextWakeupAt).toBe(runAt);

    // 3. Delegated child running -> parent S2 becomes waiting_delegation (outranking waiting_wakeup)
    const child = orch.createSession({ botId: bot.id, parentSessionId: s2Id });
    const childTurn = orch.submitTurn({
      callerId: "delegate",
      requestId: "req-child-1",
      sessionId: child.id,
      userPrompt: "Run tests",
    });
    const s2Deleg = orch.getSessionWithDerivedState(s2Id)!;
    expect(s2Deleg.derivedState).toBe("waiting_delegation");
    expect(s2Deleg.activeDelegationsCount).toBe(1);
    expect(s2Deleg.pendingWakeupsCount).toBe(1);

    // 4. Child creates a pending decision card -> parent S2 escalates to needs_you!
    orch.createDecisionRequest({
      sessionId: child.id,
      botId: bot.id,
      title: "Select target environment",
      question: "Deploy to staging or canary?",
      options: [{ label: "Staging" }, { label: "Canary" }],
    });
    const s2NeedsYou = orch.getSessionWithDerivedState(s2Id)!;
    expect(s2NeedsYou.derivedState).toBe("needs_you");
    expect(s2NeedsYou.pendingAttentionCount).toBe(1);

    // 5. Archive leak-guard summary accurately reports wakeups, decisions, and active delegations
    const leak = orch.computeArchiveLeakGuardSummary(s2Id);
    expect(leak.pendingWakeupsCount).toBe(1);
    expect(leak.pendingDecisionsCount).toBe(1);
    expect(leak.activeDelegationsCount).toBe(1);
    expect(leak.hasRisks).toBe(true);

    // Cancelling wakeups via helper disables pending once-jobs across chain
    expect(orch.cancelPendingWakeupsForSessions(leak.chainSessionIds)).toBe(1);
    expect(orch.getCronJob(wkp.id)?.enabled).toBe(false);

    // Silence unused var warning
    expect(childTurn.runId).toBeTruthy();
  });

  it("preserves priorCompletedCount and priorCompletedSummaries across Rollover and subsequent plan_updates", () => {
    const { coreDb, orch, bot } = setupOrchestrator();
    const s1 = orch.createSession({ botId: bot.id });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "plan-roll-1",
      sessionId: s1.id,
      userPrompt: "Implement multi-step release pipeline",
    });

    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        planId: "plan-release",
        entries: [
          { content: "Audit schema changes", status: "completed", priority: "high" },
          { content: "Implement derived state engine", status: "completed", priority: "high" },
          { content: "Add Hub API filters", status: "completed", priority: "medium" },
          { content: "Build Inspector Schedule pane", status: "in_progress", priority: "high" },
          { content: "Update ObservatoryView cron filter", status: "pending", priority: "medium" },
          { content: "Run full vitest suite", status: "pending", priority: "medium" },
        ],
      },
    });
    orch.ingestTurnEvent({
      sessionId: s1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Halfway done." },
    });

    // Trigger rollover to S2
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(s1.id);
    const t2 = orch.submitTurn({
      callerId: "test",
      requestId: "plan-roll-2",
      sessionId: s1.id,
      userPrompt: "Continue remaining UI steps",
    });
    expect(t2.rolledOverFrom).toBe(s1.id);
    const s2 = orch.getSession(t2.sessionId)!;

    expect(s2.latestPlan?.entries).toHaveLength(3);
    expect(s2.latestPlan?.priorCompletedCount).toBe(3);
    expect(s2.latestPlan?.priorCompletedSummaries).toEqual([
      "Audit schema changes",
      "Implement derived state engine",
      "Add Hub API filters",
    ]);

    // Subsequent plan_update in S2 with same planId preserves priorCompletedCount = 3
    orch.ingestTurnEvent({
      sessionId: s2.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "plan_update",
        planId: "plan-release",
        entries: [
          { content: "Build Inspector Schedule pane", status: "completed", priority: "high" },
          { content: "Update ObservatoryView cron filter", status: "in_progress", priority: "medium" },
          { content: "Run full vitest suite", status: "pending", priority: "medium" },
        ],
      },
    });
    const s2Updated = orch.getSession(s2.id)!;
    expect(s2Updated.latestPlan?.priorCompletedCount).toBe(3);
    expect(s2Updated.latestPlan?.entries.filter((e) => e.status === "completed")).toHaveLength(1);
  });

  it("auto-evolves session titles on first >=2-item plan_update and strictly respects manual renames", () => {
    const { coreDb, eventBus, orch, bot } = setupOrchestrator();
    const titleEvents: Array<{ sessionId: string; payload: unknown }> = [];
    eventBus.onDurable((ev) => {
      if (ev.kind === "session_title_updated") {
        titleEvents.push({ sessionId: ev.sessionId, payload: ev.payload });
      }
    });

    // Case A: Auto-generated URL title from turn 1 evolves on first >=2-item plan_update
    const sAuto = orch.createSession({ botId: bot.id });
    const t1 = orch.submitTurn({
      callerId: "test",
      requestId: "title-auto-1",
      sessionId: sAuto.id,
      userPrompt: "https://github.com/dawnforge2026/nous/issues/99",
    });
    expect(orch.getSession(sAuto.id)?.title).toContain("https://github.com");
    expect(isWeakOrCasualSessionTitle(orch.getSession(sAuto.id)?.title)).toBe(true);

    // 1-item plan should NOT trigger auto-evolve
    orch.ingestTurnEvent({
      sessionId: sAuto.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        entries: [{ content: "Inspect issue details", status: "in_progress", priority: "medium" }],
      },
    });
    expect(orch.getSession(sAuto.id)?.title).toContain("https://github.com");

    // First >=2-item plan triggers deterministic auto-evolve and broadcasts session_title_updated
    orch.ingestTurnEvent({
      sessionId: sAuto.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "plan_update",
        markdown: "# Refactor Wakeup Scheduler & Session Inspector\n- Split recurring vs once\n- Add UI",
        entries: [
          { content: "Read files", status: "completed", priority: "low" },
          { content: "Split recurring crons from session wakeups", status: "in_progress", priority: "high" },
          { content: "Build Inspector Schedule pane", status: "pending", priority: "medium" },
        ],
      },
    });
    expect(orch.getSession(sAuto.id)?.title).toBe("Refactor Wakeup Scheduler & Session Inspector");
    expect(titleEvents.some((e) => e.sessionId === sAuto.id)).toBe(true);

    // Case B: Manually renamed session is strictly locked and NEVER overwritten by plan_update, delegation, or rollover
    const sManual = orch.createSession({ botId: bot.id });
    const tm1 = orch.submitTurn({
      callerId: "test",
      requestId: "title-manual-1",
      sessionId: sManual.id,
      userPrompt: "hello",
    });
    orch.updateSession(sManual.id, { title: "My Pinned Release Track" });
    expect(orch.isSessionTitleManuallyLocked(sManual.id)).toBe(true);

    orch.ingestTurnEvent({
      sessionId: sManual.id,
      runId: tm1.runId,
      generation: tm1.generation,
      event: {
        type: "plan_update",
        entries: [
          { content: "Completely different plan goal A", status: "in_progress", priority: "high" },
          { content: "Completely different plan goal B", status: "pending", priority: "medium" },
        ],
      },
    });
    expect(orch.getSession(sManual.id)?.title).toBe("My Pinned Release Track");

    const batchRes = orch.maybeAutoEvolveTitleForDelegationBatch(sManual.id, [
      "Implement new feature X across nodes",
    ]);
    expect(batchRes.updated).toBe(false);
    expect(orch.getSession(sManual.id)?.title).toBe("My Pinned Release Track");

    // Even across rollover, manual lock persists!
    orch.ingestTurnEvent({
      sessionId: sManual.id,
      runId: tm1.runId,
      generation: tm1.generation,
      event: { type: "done", finalText: "Done turn 1" },
    });
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(sManual.id);
    const tm2 = orch.submitTurn({
      callerId: "test",
      requestId: "title-manual-2",
      sessionId: sManual.id,
      userPrompt: "Continue",
    });
    expect(orch.getSession(tm2.sessionId)?.title).toBe("My Pinned Release Track");

    // Case C: Explicit user refreshTitleFromCurrentGoal updates title on demand
    const refreshed = orch.refreshSessionTitleFromGoal(tm2.sessionId);
    expect(refreshed.updated).toBe(true);
    expect(refreshed.title).toBe("Completely different plan goal A");

    // Pure helpers sanity checks
    expect(
      deriveTitleFromPlanSnapshot({
        entries: [
          { content: "Read files", status: "completed", priority: "low" },
          { content: "Step 1: Add archive leak-guard counts", status: "in_progress", priority: "high" },
        ],
        source: "acp",
        turnIndex: 1,
        updatedAt: Date.now(),
      }),
    ).toBe("Add archive leak-guard counts");
    expect(
      deriveTitleFromContinuityBrief("## Goal\nStabilize cross-platform wakeup delivery\n## Progress\n- Done"),
    ).toBe("Stabilize cross-platform wakeup delivery");
    expect(
      deriveGoalSessionTitle({
        workstreamTitle: "Release v0.9.1",
        stageTag: "Verification",
      }),
    ).toBe("Release v0.9.1 · Verification");
  });

  it("includes active cross-Hub external_delegations in derivedState with rollover inheritance, non-fork isolation, terminal reset & legacy table safety", () => {
    const { coreDb, orch, bot } = setupOrchestrator();

    const s1 = orch.createSession({ botId: bot.id });
    expect(orch.getSessionWithDerivedState(s1.id)?.derivedState).toBe("idle");

    // 1. Active running external delegation -> waiting_delegation + activeDelegationTargets
    const ext1 = orch.createExternalDelegation({
      parentSessionId: s1.id,
      targetHubLabel: "Remote Hub",
      targetBotName: "remote-qa",
      remoteSessionId: "sess_remote_001",
      title: "Run cross-hub QA suite",
      status: "running",
      wakePolicy: "immediate",
      stepCount: 0,
      wakeParentOnComplete: true,
    });

    const s1Active = orch.getSessionWithDerivedState(s1.id)!;
    expect(s1Active.derivedState).toBe("waiting_delegation");
    expect(s1Active.activeDelegationsCount).toBe(1);
    expect(s1Active.activeDelegationTargets).toEqual(["remote-qa"]);

    // Second pending external delegation increases count & merges targets cleanly
    const ext2 = orch.createExternalDelegation({
      parentSessionId: s1.id,
      targetHubLabel: "Remote Hub",
      targetBotName: "remote-reviewer",
      remoteSessionId: "sess_remote_002",
      title: "Review PR diff",
      status: "pending",
      wakePolicy: "immediate",
      stepCount: 0,
      wakeParentOnComplete: true,
    });
    const s1Both = orch.getSessionWithDerivedState(s1.id)!;
    expect(s1Both.derivedState).toBe("waiting_delegation");
    expect(s1Both.activeDelegationsCount).toBe(2);
    expect(s1Both.activeDelegationTargets).toEqual(
      expect.arrayContaining(["remote-qa", "remote-reviewer"]),
    );

    // 2. Rollover S1 -> S2: S2 inherits active external_delegations across rollover chain
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(s1.id);
    const rollTurn = orch.submitTurn({
      callerId: "test",
      requestId: "ext-rollover-1",
      sessionId: s1.id,
      userPrompt: "Continue after rollover",
    });
    expect(rollTurn.rolledOverFrom).toBe(s1.id);
    const s2Id = rollTurn.sessionId;

    // While S2 is running, running takes precedence over waiting_delegation
    expect(orch.getSessionWithDerivedState(s2Id)?.derivedState).toBe("running");

    // Finish S2 turn -> settles to waiting_delegation (inheriting S1's active external delegations)
    orch.ingestTurnEvent({
      sessionId: s2Id,
      runId: rollTurn.runId,
      generation: rollTurn.generation,
      event: { type: "done", finalText: "Waiting for remote QA" },
    });
    const s2Waiting = orch.getSessionWithDerivedState(s2Id)!;
    expect(s2Waiting.derivedState).toBe("waiting_delegation");
    expect(s2Waiting.activeDelegationsCount).toBe(2);
    expect(s2Waiting.activeDelegationTargets).toEqual(
      expect.arrayContaining(["remote-qa", "remote-reviewer"]),
    );

    // Archive leak guard also accounts for active external delegations
    const leak = orch.computeArchiveLeakGuardSummary(s2Id);
    expect(leak.activeDelegationsCount).toBe(2);
    expect(leak.hasRisks).toBe(true);

    // 3. Non-fork isolation: Forked child of S2 MUST NOT inherit S2's external delegations
    const forkRes = orch.forkSession({
      sourceSessionId: s2Id,
      title: "Experimental Fork",
    });
    const sForkId = forkRes.session.id;
    const sForkState = orch.getSessionWithDerivedState(sForkId)!;
    expect(sForkState.derivedState).toBe("idle");
    expect(sForkState.activeDelegationsCount).toBe(0);
    expect(sForkState.activeDelegationTargets).toBeUndefined();

    // External delegation created on sFork stays isolated to sFork (does NOT leak to S2)
    const extFork = orch.createExternalDelegation({
      parentSessionId: sForkId,
      targetHubLabel: "Fork Peer",
      targetBotName: "fork-worker",
      remoteSessionId: "sess_remote_fork",
      title: "Fork experiment",
      status: "running",
      wakePolicy: "immediate",
      stepCount: 0,
      wakeParentOnComplete: true,
    });
    expect(orch.getSessionWithDerivedState(sForkId)?.derivedState).toBe("waiting_delegation");
    expect(orch.getSessionWithDerivedState(sForkId)?.activeDelegationsCount).toBe(1);
    expect(orch.getSessionWithDerivedState(s2Id)?.activeDelegationsCount).toBe(2);
    expect(orch.getSessionWithDerivedState(s2Id)?.activeDelegationTargets).not.toContain(
      "fork-worker",
    );

    // 4. Terminal transitions return parent session to idle cleanly
    orch.updateExternalDelegation(ext1.record.id, { status: "completed", summary: "PASS" });
    expect(orch.getSessionWithDerivedState(s2Id)?.derivedState).toBe("waiting_delegation");
    expect(orch.getSessionWithDerivedState(s2Id)?.activeDelegationsCount).toBe(1);
    expect(orch.getSessionWithDerivedState(s2Id)?.activeDelegationTargets).toEqual([
      "remote-reviewer",
    ]);

    orch.updateExternalDelegation(ext2.record.id, { status: "failed", summary: "Timeout" });
    const s2Idle = orch.getSessionWithDerivedState(s2Id)!;
    expect(s2Idle.derivedState).toBe("idle");
    expect(s2Idle.activeDelegationsCount).toBe(0);
    expect(s2Idle.activeDelegationTargets).toBeUndefined();

    orch.updateExternalDelegation(extFork.record.id, { status: "cancelled" });
    expect(orch.getSessionWithDerivedState(sForkId)?.derivedState).toBe("idle");

    // 5. Legacy fixture safety: missing external_delegations table never throws
    coreDb.db.exec("DROP TABLE external_delegations");
    const safeAfterDrop = orch.getSessionWithDerivedState(s2Id)!;
    expect(safeAfterDrop.derivedState).toBe("idle");
    expect(safeAfterDrop.activeDelegationsCount).toBe(0);
  });

  it("cleanSessionPreviewText strips nested-parenthesis execution notes and XML/quote wrappers cleanly", () => {
    // 1. Nested ASCII & fullwidth parentheses inside Chinese execution note
    const nestedZh =
      "帮我查一下今天的构建日志（执行说明：请先用 nous_session_status（如果可用）检查状态，再返回(JSON)摘要（不要修改文件））";
    expect(cleanSessionPreviewText(nestedZh)).toBe("帮我查一下今天的构建日志");

    // 2. Nested parentheses inside English execution note (both closed and unclosed)
    const nestedEn =
      "Fix login regression (Execution note: verify OAuth2 (PKCE) flow and retry (max 3))";
    expect(cleanSessionPreviewText(nestedEn)).toBe("Fix login regression");

    const unclosedNested =
      "Deploy release build (Execution instructions: check staging (us-east-1) and logs";
    expect(cleanSessionPreviewText(unclosedNested)).toBe("Deploy release build");

    // 3. Preserves normal non-execution parenthetical text (including nested parens)
    expect(cleanSessionPreviewText("Update parser (supports (a + b) expressions)")).toBe(
      "Update parser (supports (a + b) expressions)",
    );

    // 4. Strips raw XML wrapper tags (<forwarded_messages>, <card...>, <p>, <br>, <quote>) & bracketed quote headers
    const wrapped =
      '<forwarded_messages count="2"><card title="Alert"><p>[Quoted message from Alice] Check CI failure<br/>on main branch</p></card></forwarded_messages>';
    expect(formatSessionPreviewText(wrapped, 120)).toBe("Check CI failure on main branch");

    expect(cleanSessionPreviewText("【引用消息】请确认发布窗口")).toBe("请确认发布窗口");
    expect(cleanSessionPreviewText("[Reply to Bob] Ship PR #235")).toBe("Ship PR #235");

    // 5. Preserves TypeScript generic syntax (Array<string>, Map<string, p>) and card title fallback
    expect(cleanSessionPreviewText("Refactor Array<string> and Map<string, p> helpers")).toBe(
      "Refactor Array<string> and Map<string, p> helpers",
    );
    expect(sanitizeSessionTitle('<card title="Build Summary"></card>')).toBe("Build Summary");
  });

  it("allows titleLocked: false provisional titles to evolve across plan_update, delegation_batch, and rollover until manually renamed", () => {
    const { coreDb, orch, bot } = setupOrchestrator();

    // 1. Provisional non-casual title with titleLocked: false evolves on delegation_batch
    const sDeleg = orch.createSession({
      botId: bot.id,
      title: "External Chat Thread #42",
      titleLocked: false,
    });
    expect(orch.isSessionTitleManuallyLocked(sDeleg.id)).toBe(false);
    const batchEvolved = orch.maybeAutoEvolveTitleForDelegationBatch(sDeleg.id, [
      "# Migrate Session Preview Sanitizer\nFix nested paren stripping",
    ]);
    expect(batchEvolved.updated).toBe(true);
    expect(orch.getSession(sDeleg.id)?.title).toBe("Migrate Session Preview Sanitizer");

    // 2. Provisional non-casual title with titleLocked: false evolves on rollover
    const sRoll = orch.createSession({
      botId: bot.id,
      title: "Incoming IM Topic #99",
      titleLocked: false,
    });
    expect(orch.isSessionTitleManuallyLocked(sRoll.id)).toBe(false);
    const r1 = orch.submitTurn({
      callerId: "test",
      requestId: "roll-unlocked-1",
      sessionId: sRoll.id,
      userPrompt: "Start working on database WAL compaction",
    });
    orch.ingestTurnEvent({
      sessionId: sRoll.id,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "done", finalText: "Finished initial analysis." },
    });
    coreDb.db
      .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
      .run(sRoll.id);
    const r2 = orch.submitTurn({
      callerId: "test",
      requestId: "roll-unlocked-2",
      sessionId: sRoll.id,
      userPrompt: "Continue compaction work",
      precomputedContinuityBrief: "## Goal\nOptimize SQLite WAL Compaction\n## Progress\n- Analyzed locks",
    });
    expect(r2.rolledOverFrom).toBe(sRoll.id);
    expect(orch.getSession(r2.sessionId)?.title).toBe("Optimize SQLite WAL Compaction");

    // 3. Explicit titleLocked: true locks even a casual title
    const sExplicitLock = orch.createSession({
      botId: bot.id,
      title: "Hi",
      titleLocked: true,
    });
    expect(orch.isSessionTitleManuallyLocked(sExplicitLock.id)).toBe(true);

    // 4. displayPreview populates first_user_preview (Turn 1) & last_message_preview while keeping full user_msg text
    const sPreview = orch.createSession({ botId: bot.id });
    const p1 = orch.submitTurn({
      callerId: "test",
      requestId: "preview-t1",
      sessionId: sPreview.id,
      userPrompt: "Full detailed prompt with raw metadata and long body text",
      displayPreview: "Short Turn 1 Preview",
      ephemeralContext: "<turn_hint>keep concise</turn_hint>",
    });
    const afterP1 = orch.getSession(sPreview.id)!;
    expect(afterP1.firstUserPreview).toBe("Short Turn 1 Preview");
    expect(afterP1.lastMessagePreview).toBe("Short Turn 1 Preview");
    const userEvt1 = orch.listSessionEvents(sPreview.id, 10).find((e) => e.kind === "user_msg");
    expect((userEvt1?.payload as { text: string }).text).toBe(
      "Full detailed prompt with raw metadata and long body text",
    );
    expect(JSON.stringify(userEvt1?.payload)).not.toContain("<turn_hint>");

    // Outbox payload carries ephemeralContext
    const outboxRow = coreDb.db
      .prepare("SELECT payload_json FROM outbox_effects WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .get(p1.runId) as { payload_json: string } | undefined;
    expect(JSON.parse(outboxRow!.payload_json).ephemeralContext).toBe(
      "<turn_hint>keep concise</turn_hint>",
    );

    // Turn 2 displayPreview updates lastMessagePreview without overwriting firstUserPreview
    orch.ingestTurnEvent({
      sessionId: sPreview.id,
      runId: p1.runId,
      generation: p1.generation,
      event: { type: "done", finalText: "Done 1" },
    });
    orch.submitTurn({
      callerId: "test",
      requestId: "preview-t2",
      sessionId: sPreview.id,
      userPrompt: "Second verbose prompt",
      displayPreview: "Short Turn 2 Preview",
    });
    const afterP2 = orch.getSession(sPreview.id)!;
    expect(afterP2.firstUserPreview).toBe("Short Turn 1 Preview");
    expect(afterP2.lastMessagePreview).toBe("Short Turn 2 Preview");
  });
});
