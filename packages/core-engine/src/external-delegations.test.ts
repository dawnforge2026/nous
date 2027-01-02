import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  TaskTraceResponseSchema,
} from "@nous/protocol";
import {
  applyMigrationV21,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  hashExternalCallbackToken,
  SCHEMA_VERSION,
  verifyExternalCallbackTokenHash,
} from "./index.js";

function seedBase(orch: CoreOrchestrator) {
  orch.upsertNode({
    id: "node-fed-1",
    name: "Local Coordinator Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub-fed-1",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  const bot = orch.createBot({
    name: "CoordinatorBot",
    defaultNodeId: "node-fed-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    permissionPolicy: "L1",
    homeDir: "/workspaces/coordinator",
    tokenBudgetPerRoot: 0,
  });
  const rootSession = orch.createSession({
    botId: bot.id,
    title: "Cross-Hub Orchestration",
  });
  return { bot, rootSession };
}

describe("@nous/core-engine Wave B4: SQLite v21 external_delegations & federation tracking", () => {
  it("applies v21 migration standalone and idempotently, creates all indexes, and sets SCHEMA_VERSION = 21", () => {
    const standalone = new DatabaseSync(":memory:");
    try {
      applyMigrationV21(standalone);
      applyMigrationV21(standalone);

      const cols = (
        standalone.prepare("PRAGMA table_info(external_delegations)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(cols).toEqual(
        expect.arrayContaining([
          "id",
          "parent_session_id",
          "root_session_id",
          "workstream_id",
          "batch_key",
          "wake_policy",
          "target_hub_label",
          "target_profile",
          "target_bot_name",
          "remote_session_id",
          "remote_hub_url",
          "title",
          "branch_name",
          "status",
          "step_count",
          "summary",
          "pr_url",
          "callback_token_hash",
          "wake_parent_on_complete",
          "wake_dispatched_at",
          "created_at",
          "updated_at",
          "completed_at",
        ]),
      );

      const indexes = (
        standalone
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_external_delegations_parent",
          "idx_external_delegations_root",
          "idx_external_delegations_remote_session",
          "idx_external_delegations_batch",
        ]),
      );
    } finally {
      standalone.close();
    }

    const coreDb = new CoreDatabase(":memory:");
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(21);
      const meta = coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(meta.value).toBe(String(SCHEMA_VERSION));
    } finally {
      coreDb.close();
    }
  });

  it("persists only SHA-256 callback_token_hash, verifies via timingSafeEqual, redacts secrets, and clamps summary length", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus(), {
      redactSecrets: (txt) => txt.replace(/CUSTOM_SECRET_[A-Z0-9]+/g, "[REDACTED_CUSTOM]"),
    });
    try {
      const { rootSession } = seedBase(orch);

      const syntheticGhToken = ["ghp", "_1234567890abcdef123456"].join("");
      const syntheticApiKey = ["sk-ant-", "secretvalue1234567890"].join("");
      const created = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "sess_remote_001",
        remoteHubUrl: "https://maintainer.example.com",
        title: `Fix leak with CUSTOM_SECRET_XYZ99 and ${syntheticGhToken}`,
        branchName: "fix/leak-guard",
        status: "running",
        stepCount: 0,
        summary: `Initial token ${syntheticApiKey}`,
        wakeParentOnComplete: true,
        wakePolicy: "immediate",
      });

      expect(created.callbackToken).toMatch(/^extcb_[a-f0-9]{64}$/);
      expect(created.record.title).not.toContain("CUSTOM_SECRET_XYZ99");
      expect(created.record.title).not.toContain(syntheticGhToken);
      expect(created.record.title).toContain("[REDACTED_CUSTOM]");
      expect(created.record.title).toContain("[REDACTED_SECRET]");
      expect(created.record.summary).not.toContain(syntheticApiKey);
      expect(created.record.summary).toContain("[REDACTED_SECRET]");

      // Verify SQLite never stores plaintext callbackToken
      const rawRow = coreDb.db
        .prepare("SELECT callback_token_hash FROM external_delegations WHERE id = ?")
        .get(created.record.id) as { callback_token_hash: string };
      expect(rawRow.callback_token_hash).toBe(hashExternalCallbackToken(created.callbackToken));
      expect(rawRow.callback_token_hash).not.toBe(created.callbackToken);
      expect(verifyExternalCallbackTokenHash(created.callbackToken, rawRow.callback_token_hash)).toBe(
        true,
      );
      expect(verifyExternalCallbackTokenHash("extcb_wrong", rawRow.callback_token_hash)).toBe(false);
      expect(verifyExternalCallbackTokenHash("", rawRow.callback_token_hash)).toBe(false);

      expect(
        orch.verifyExternalDelegationCallbackToken(created.record.id, created.callbackToken)?.id,
      ).toBe(created.record.id);
      expect(
        orch.verifyExternalDelegationCallbackToken(created.record.id, "wrong-token"),
      ).toBeNull();
      expect(
        orch.verifyExternalDelegationCallbackToken("extdel_nonexistent", created.callbackToken),
      ).toBeNull();

      // Reject non-http(s) or credential-bearing URLs
      expect(() =>
        orch.createExternalDelegation({
          parentSessionId: rootSession.id,
          targetHubLabel: "Bad Hub",
          targetBotName: "Bot",
          remoteSessionId: "sess_bad_1",
          remoteHubUrl: "javascript:alert(1)",
          title: "Bad URL",
          status: "running",
          stepCount: 0,
          wakePolicy: "immediate",
          wakeParentOnComplete: true,
        }),
      ).toThrow();

      expect(() =>
        orch.createExternalDelegation({
          parentSessionId: rootSession.id,
          targetHubLabel: "Cred Hub",
          targetBotName: "Bot",
          remoteSessionId: "sess_bad_2",
          remoteHubUrl: "https://admin:supersecret@maintainer.example.com",
          title: "Cred URL",
          status: "running",
          stepCount: 0,
          wakePolicy: "immediate",
          wakeParentOnComplete: true,
        }),
      ).toThrow();

      // Verify summary clamping (<= 2000 chars) + redaction on update
      const hugeSummary = `Bearer mySecretToken123456 ${"A".repeat(3500)}`;
      const updated = orch.updateExternalDelegation(created.record.id, {
        status: "running",
        stepCount: 5,
        summary: hugeSummary,
      });
      expect(updated).not.toBeNull();
      expect(updated!.shouldWakeParent).toBe(false);
      expect(updated!.record.stepCount).toBe(5);
      expect(updated!.record.summary!.length).toBeLessThanOrEqual(
        EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
      );
      expect(updated!.record.summary).not.toContain("mySecretToken123456");
      expect(updated!.record.summary).toContain("[REDACTED_SECRET]");
    } finally {
      coreDb.close();
    }
  });

  it("enforces immediate vs wait_all batch wakeup semantics with strict idempotency and includes records in traces", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { rootSession } = seedBase(orch);
      const ws = orch.createWorkstream({ title: "Wave B4 Federation" });
      orch.bindSessionToWorkstream(rootSession.id, ws.id, { includeSubtree: true });

      // 1. Immediate policy: wakes once on completion, never twice
      const imm = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Maintainer Hub",
        targetBotName: "BotAlpha",
        remoteSessionId: "remote_imm_1",
        title: "Immediate task",
        status: "running",
        stepCount: 1,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      const immStep = orch.updateExternalDelegation(imm.record.id, {
        status: "running",
        stepCount: 4,
        summary: "Building packages",
      })!;
      expect(immStep.shouldWakeParent).toBe(false);

      const immDone1 = orch.updateExternalDelegation(imm.record.id, {
        status: "completed",
        stepCount: 9,
        summary: "All tests passed",
        prUrl: "https://github.com/example/repo/pull/101",
      })!;
      expect(immDone1.shouldWakeParent).toBe(true);
      expect(immDone1.wakeRecords).toHaveLength(1);
      expect(immDone1.record.wakeDispatchedAt).toBeTypeOf("number");
      expect(immDone1.record.completedAt).toBeTypeOf("number");

      // Duplicate terminal callback is strictly idempotent
      const immDone2 = orch.updateExternalDelegation(imm.record.id, {
        status: "completed",
        stepCount: 9,
        summary: "Retry callback",
      })!;
      expect(immDone2.shouldWakeParent).toBe(false);
      expect(immDone2.wakeRecords).toHaveLength(0);

      // 2. wakeParentOnComplete: false never wakes
      const silent = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Maintainer Hub",
        targetBotName: "BotSilent",
        remoteSessionId: "remote_silent_1",
        title: "Silent task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: false,
      });
      const silentDone = orch.updateExternalDelegation(silent.record.id, {
        status: "completed",
        stepCount: 2,
      })!;
      expect(silentDone.shouldWakeParent).toBe(false);
      expect(silentDone.record.wakeDispatchedAt).toBeNull();

      // 3. wait_all batch barrier: waits until every sibling reaches terminal state, then wakes ONCE
      const batchA = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        batchKey: "wave-b-batch-1",
        wakePolicy: "wait_all",
        targetHubLabel: "Maintainer Hub",
        targetBotName: "BotOne",
        remoteSessionId: "remote_b_1",
        title: "Parallel Track A",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: true,
      });
      const batchB = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        batchKey: "wave-b-batch-1",
        wakePolicy: "wait_all",
        targetHubLabel: "Maintainer Hub",
        targetBotName: "BotTwo",
        remoteSessionId: "remote_b_2",
        title: "Parallel Track B",
        status: "running",
        stepCount: 0,
        wakeParentOnComplete: true,
      });

      const batchADone = orch.updateExternalDelegation(batchA.record.id, {
        status: "completed",
        stepCount: 6,
        summary: "Track A green",
      })!;
      expect(batchADone.shouldWakeParent).toBe(false);
      expect(batchADone.record.wakeDispatchedAt).toBeNull();

      // Duplicate terminal callback on Track A still must not wake while Track B runs
      const batchADup = orch.updateExternalDelegation(batchA.record.id, {
        status: "completed",
        stepCount: 6,
      })!;
      expect(batchADup.shouldWakeParent).toBe(false);

      // Track B finishes with failure -> entire batch is now terminal -> wakes ONCE with both records!
      const batchBDone = orch.updateExternalDelegation(batchB.record.id, {
        status: "failed",
        stepCount: 3,
        summary: "Track B lint error",
      })!;
      expect(batchBDone.shouldWakeParent).toBe(true);
      expect(batchBDone.wakeRecords.map((r) => r.id)).toEqual([batchA.record.id, batchB.record.id]);
      expect(batchBDone.wakeRecords.every((r) => r.wakeDispatchedAt !== null)).toBe(true);

      // Re-sending callback on Track B must not wake again
      const batchBDup = orch.updateExternalDelegation(batchB.record.id, {
        status: "failed",
        stepCount: 3,
      })!;
      expect(batchBDup.shouldWakeParent).toBe(false);

      // 4. TaskTrace & WorkstreamTrace include all externalDelegations and parse cleanly via Zod
      const taskTrace = TaskTraceResponseSchema.parse(orch.getTaskTrace(rootSession.id));
      expect(taskTrace.externalDelegations).toHaveLength(4);
      expect(taskTrace.externalDelegations.map((d) => d.id)).toEqual([
        imm.record.id,
        silent.record.id,
        batchA.record.id,
        batchB.record.id,
      ]);

      const wsTrace = TaskTraceResponseSchema.parse(orch.getWorkstreamTrace(ws.id));
      expect(wsTrace.externalDelegations).toHaveLength(4);
    } finally {
      coreDb.close();
    }
  });

  it("resolves active rollover successor parent session and lists delegations across rollover lanes", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { rootSession } = seedBase(orch);

      const tracked = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Maintainer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "remote_ro_1",
        title: "Long running PR task",
        status: "running",
        stepCount: 1,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // Force rollover Gen#1 -> Gen#2
      const t1 = orch.submitTurn({
        callerId: "test",
        requestId: "ro_t1",
        sessionId: rootSession.id,
        userPrompt: "Fill context",
      });
      orch.ingestTurnEvent({
        sessionId: rootSession.id,
        runId: t1.runId,
        generation: t1.generation,
        event: {
          type: "usage",
          inputTokens: 240_000,
          cachedTokens: 0,
          outputTokens: 2_000,
          peakContextTokens: 242_000,
        },
      });
      orch.ingestTurnEvent({
        sessionId: rootSession.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "done", finalText: "Done gen1" },
      });
      const t2 = orch.submitTurn({
        callerId: "test",
        requestId: "ro_t2",
        sessionId: rootSession.id,
        userPrompt: "Continue in gen2",
      });
      expect(t2.rolledOverFrom).toBe(rootSession.id);
      const gen2Id = t2.sessionId;

      // Active parent resolver follows closed Gen#1 -> active Gen#2
      const activeParent = orch.resolveActiveExternalDelegationParent(rootSession.id);
      expect(activeParent?.id).toBe(gen2Id);

      // Listing delegations on Gen#2 returns the delegation registered on Gen#1 in the same rollover lane
      const listedOnGen2 = orch.listExternalDelegationsForSession(gen2Id);
      expect(listedOnGen2.map((d) => d.id)).toEqual([tracked.record.id]);
    } finally {
      coreDb.close();
    }
  });

  it("cancelSessionTree cancels active external_delegations, enqueues federation.cancel_remote outbox effects, and listStaleRunningExternalDelegations filters by staleness", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { bot, rootSession } = seedBase(orch);
      const childSession = orch.createSession({
        botId: bot.id,
        parentSessionId: rootSession.id,
      });

      const t0 = 1_700_000_000_000;
      const activeRootExt = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Peer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_root_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Root active remote task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
        now: t0,
      });
      const activeChildExt = orch.createExternalDelegation({
        parentSessionId: childSession.id,
        targetHubLabel: "Peer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_child_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Child active remote task",
        status: "pending",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
        now: t0 + 120_000,
      });
      const doneExt = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Peer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_done_1",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Already done remote task",
        status: "completed",
        stepCount: 2,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
        now: t0,
      });

      // Stale query at t0 + 60_000 with threshold 30_000 only picks activeRootExt (updated_at = t0)
      const stale = orch.listStaleRunningExternalDelegations(30_000, t0 + 60_000);
      expect(stale.map((d) => d.id)).toEqual([activeRootExt.record.id]);

      // cancelSessionTree cancels active external delegations across root + child and enqueues control-lane cancel effects
      const cancelRes = orch.cancelSessionTree(rootSession.id, "owner_stopped_tree");
      expect(cancelRes.cancelledExternalDelegationIds.sort()).toEqual(
        [activeRootExt.record.id, activeChildExt.record.id].sort(),
      );
      expect(orch.getExternalDelegation(activeRootExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(activeChildExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(doneExt.record.id)?.status).toBe("completed");

      const outboxEffects = orch.claimPendingOutbox("control", 20);
      const remoteCancels = outboxEffects.filter(
        (e) => e.effectType === "federation.cancel_remote",
      );
      expect(remoteCancels).toHaveLength(2);
      expect(
        remoteCancels
          .map((e) => (e.payload as { remoteSessionId?: string }).remoteSessionId)
          .sort(),
      ).toEqual(["rem_child_1", "rem_root_1"]);
    } finally {
      coreDb.close();
    }
  });

  it("cancelSessionTree on parent leaves sidechat and fork external_delegations untouched while cancelling parent/delegation ones", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { bot, rootSession } = seedBase(orch);
      const delegationChild = orch.createSession({
        botId: bot.id,
        parentSessionId: rootSession.id,
      });
      const sidechat = orch.createSidechatSession({
        parentSessionId: rootSession.id,
        firstQuestion: "Check peer status",
      });
      const forked = orch.forkSession({
        sourceSessionId: rootSession.id,
        atTurn: 0,
      }).session;

      const rootExt = orch.createExternalDelegation({
        parentSessionId: rootSession.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_parent_only",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Root remote task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const delegationExt = orch.createExternalDelegation({
        parentSessionId: delegationChild.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_delegation_only",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Delegation remote task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const sidechatExt = orch.createExternalDelegation({
        parentSessionId: sidechat.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_sidechat_isolated",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Sidechat remote task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const forkExt = orch.createExternalDelegation({
        parentSessionId: forked.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "rem_fork_isolated",
        remoteHubUrl: "http://127.0.0.1:9991",
        title: "Fork remote task",
        status: "running",
        stepCount: 0,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      const parentCancel = orch.cancelSessionTree(rootSession.id, "cockpit_user_cancelled");
      expect(parentCancel.cancelledSessionIds.sort()).toEqual(
        [rootSession.id, delegationChild.id].sort(),
      );
      expect(parentCancel.cancelledExternalDelegationIds.sort()).toEqual(
        [rootExt.record.id, delegationExt.record.id].sort(),
      );
      expect(orch.getExternalDelegation(rootExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(delegationExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(sidechatExt.record.id)?.status).toBe("running");
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("running");

      const parentEffects = orch
        .claimPendingOutbox("control", 20)
        .filter((e) => e.effectType === "federation.cancel_remote")
        .map((e) => (e.payload as { remoteSessionId?: string }).remoteSessionId)
        .sort();
      expect(parentEffects).toEqual(["rem_delegation_only", "rem_parent_only"]);

      // Direct cancel on sidechat and fork cancels their respective external delegations
      const sideCancel = orch.cancelSessionTree(sidechat.id, "cockpit_user_cancelled");
      expect(sideCancel.cancelledExternalDelegationIds).toEqual([sidechatExt.record.id]);
      expect(orch.getExternalDelegation(sidechatExt.record.id)?.status).toBe("cancelled");
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("running");

      const forkCancel = orch.cancelSessionTree(forked.id, "cockpit_user_cancelled");
      expect(forkCancel.cancelledExternalDelegationIds).toEqual([forkExt.record.id]);
      expect(orch.getExternalDelegation(forkExt.record.id)?.status).toBe("cancelled");

      const directEffects = orch
        .claimPendingOutbox("control", 20)
        .filter((e) => e.effectType === "federation.cancel_remote")
        .map((e) => (e.payload as { remoteSessionId?: string }).remoteSessionId)
        .sort();
      expect(directEffects).toEqual(["rem_fork_isolated", "rem_sidechat_isolated"]);
    } finally {
      coreDb.close();
    }
  });

  it("isolates subtree queries, delegationAncestorSessionIds, derivedState, and traces across fork and sidechat boundaries while preserving genuine delegation & rollover traversal", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    try {
      const { bot, rootSession } = seedBase(orch);
      const ws = orch.createWorkstream({ title: "Subtree Isolation WS" });
      orch.bindSessionToWorkstream(rootSession.id, ws.id, { includeSubtree: true });

      // Unrelated second root in the same workstream (must not leak into rootSession's task trace)
      const unrelatedRoot = orch.createSession({
        botId: bot.id,
        workstreamId: ws.id,
        title: "Unrelated Root in Same WS",
      });
      const extUnrelated = orch.createExternalDelegation({
        parentSessionId: unrelatedRoot.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "OtherBot",
        remoteSessionId: "rem_unrelated_ws",
        title: "Unrelated WS task",
        status: "running",
        stepCount: 1,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // root -> A (delegation) -> B (fork, same root_session_id) -> C (delegation)
      //                        -> S (sidechat, same root_session_id)
      const sessionA = orch.createSession({
        botId: bot.id,
        parentSessionId: rootSession.id,
        title: "Session A",
      });
      const forkB = orch.forkSession({
        sourceSessionId: sessionA.id,
        atTurn: 0,
        title: "Fork B",
      }).session;
      const sidechatS = orch.createSidechatSession({
        parentSessionId: sessionA.id,
        firstQuestion: "Inspect logs in sidechat",
      });
      const childC = orch.createSession({
        botId: bot.id,
        parentSessionId: forkB.id,
        title: "Delegated Child C of Fork B",
      });

      expect(forkB.rootSessionId).toBe(rootSession.id);
      expect(sidechatS.rootSessionId).toBe(rootSession.id);
      expect(childC.rootSessionId).toBe(rootSession.id);

      const extB = orch.createExternalDelegation({
        parentSessionId: forkB.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "ForkWorker",
        remoteSessionId: "rem_fork_b",
        title: "Fork B external task",
        status: "running",
        stepCount: 12,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const extS = orch.createExternalDelegation({
        parentSessionId: sidechatS.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "SidechatWorker",
        remoteSessionId: "rem_sidechat_s",
        title: "Sidechat S external task",
        status: "running",
        stepCount: 8,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });
      const extC = orch.createExternalDelegation({
        parentSessionId: childC.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "ChildCWorker",
        remoteSessionId: "rem_child_c",
        title: "Child C external task",
        status: "running",
        stepCount: 5,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      // 1. Fork & SideChat isolation on subtree scope
      expect(orch.listExternalDelegationsForSession(sessionA.id, { scope: "subtree" })).toEqual([]);
      expect(orch.listExternalDelegationsForSession(rootSession.id, { scope: "subtree" })).toEqual([]);
      expect(
        orch.listExternalDelegationsForSession(sidechatS.id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extS.record.id]);
      expect(
        orch.listExternalDelegationsForSession(forkB.id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extB.record.id, extC.record.id]);

      // Backward compat: explicit scope="root" still queries by root_session_id
      expect(
        orch.listExternalDelegationsForSession(rootSession.id, { scope: "root" }).map((d) => d.id),
      ).toEqual([extB.record.id, extS.record.id, extC.record.id]);

      // 2. Delegation-only ancestor walks stop strictly at fork & sidechat boundaries
      expect(orch.getDelegationAncestorSessionIds(forkB.id)).toEqual([forkB.id]);
      expect(orch.getDelegationAncestorSessionIds(sidechatS.id)).toEqual([sidechatS.id]);
      expect(orch.getDelegationAncestorSessionIds(childC.id)).toEqual([childC.id, forkB.id]);
      expect(orch.getDelegationAncestorSessionIds(childC.id)).not.toContain(sessionA.id);
      expect(orch.getDelegationAncestorSessionIds(childC.id)).not.toContain(rootSession.id);

      // 3. Rollover successor B2 of Fork B still sees [extB, extC] via logical_lane_id & does NOT cross fork into A/root
      coreDb.db
        .prepare("UPDATE sessions SET peak_context_tokens = context_window_tokens WHERE id = ?")
        .run(forkB.id);
      const rollTurn = orch.submitTurn({
        callerId: "test",
        requestId: "fork-b-rollover-1",
        sessionId: forkB.id,
        userPrompt: "Continue fork B after rollover",
      });
      expect(rollTurn.rolledOverFrom).toBe(forkB.id);
      const forkB2Id = rollTurn.sessionId;

      expect(
        orch.listExternalDelegationsForSession(forkB2Id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extB.record.id, extC.record.id]);
      expect(orch.listExternalDelegationsForSession(sessionA.id, { scope: "subtree" })).toEqual([]);
      expect(orch.listExternalDelegationsForSession(rootSession.id, { scope: "subtree" })).toEqual([]);

      const ancestorsOfC = orch.getDelegationAncestorSessionIds(childC.id);
      expect(ancestorsOfC).toContain(childC.id);
      expect(ancestorsOfC).toContain(forkB.id);
      expect(ancestorsOfC).toContain(forkB2Id);
      expect(ancestorsOfC).not.toContain(sessionA.id);
      expect(ancestorsOfC).not.toContain(rootSession.id);

      const ancestorsOfB2 = orch.getDelegationAncestorSessionIds(forkB2Id);
      expect(ancestorsOfB2).toContain(forkB2Id);
      expect(ancestorsOfB2).toContain(forkB.id);
      expect(ancestorsOfB2).not.toContain(sessionA.id);
      expect(ancestorsOfB2).not.toContain(rootSession.id);

      // 4. Genuine delegation child under sessionA DOES propagate upward to sessionA & rootSession (but NOT into forkB/sidechatS)
      const childD = orch.createSession({
        botId: bot.id,
        parentSessionId: sessionA.id,
        title: "Delegated Child D of A",
      });
      const extD = orch.createExternalDelegation({
        parentSessionId: childD.id,
        targetHubLabel: "Peer Hub",
        targetBotName: "ChildDWorker",
        remoteSessionId: "rem_child_d",
        title: "Child D external task",
        status: "running",
        stepCount: 3,
        wakePolicy: "immediate",
        wakeParentOnComplete: true,
      });

      expect(
        orch.listExternalDelegationsForSession(sessionA.id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extD.record.id]);
      expect(
        orch.listExternalDelegationsForSession(rootSession.id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extD.record.id]);
      expect(
        orch.listExternalDelegationsForSession(forkB2Id, { scope: "subtree" }).map((d) => d.id),
      ).toEqual([extB.record.id, extC.record.id]);
      expect(orch.getDelegationAncestorSessionIds(childD.id)).toEqual([
        childD.id,
        sessionA.id,
        rootSession.id,
      ]);

      // 5. Session derivedState stays completely isolated from fork & sidechat external delegations
      const stateA = orch.getSessionWithDerivedState(sessionA.id)!;
      expect(stateA.derivedState).toBe("idle");
      expect(stateA.activeDelegationsCount).toBe(0);
      expect(stateA.activeDelegationTargets).toBeUndefined();

      // 6. getTaskTrace excludes hidden sidechat external delegations and unrelated workstream roots
      const traceA = TaskTraceResponseSchema.parse(orch.getTaskTrace(sessionA.id));
      const traceExtIds = traceA.externalDelegations.map((d) => d.id);
      expect(traceExtIds).not.toContain(extS.record.id);
      expect(traceExtIds).not.toContain(extUnrelated.record.id);
      expect(traceExtIds).toContain(extD.record.id);

      const traceSidechat = TaskTraceResponseSchema.parse(orch.getTaskTrace(sidechatS.id));
      expect(traceSidechat.externalDelegations.map((d) => d.id)).toEqual([extS.record.id]);
    } finally {
      coreDb.close();
    }
  });
});
