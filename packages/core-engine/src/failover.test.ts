import { afterEach, describe, expect, it } from "vitest";
import { ACP_EXTENSION_MAX_PAYLOAD_BYTES } from "@nous/protocol";
import {
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  ProviderCircuitBreaker,
  mergeBotFailoverConfig,
  parseBotFailoverConfig,
} from "./index.js";
import { selectNextFallbackTarget } from "./orchestrator/failover.js";

describe("@nous/core-engine provider auto-failover (Zero-Mutation Gate) & ACP extensions", () => {
  const dbs: CoreDatabase[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) {
      db.close();
    }
  });

  function setupTestCluster() {
    const coreDb = new CoreDatabase(":memory:");
    dbs.push(coreDb);
    const eventBus = new CoreEventBus();
    const orchestrator = new CoreOrchestrator(coreDb, eventBus);

    orchestrator.upsertNode({
      id: "node-1",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-test-key",
      capabilities: {
        acpProviders: ["codex-acp", "claude-code-acp", "gemini-cli"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });

    const bot = orchestrator.createBot({
      id: "bot-failover",
      name: "Failover Bot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/workspace/demo",
      fallbackProviders: [
        { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
        { provider: "gemini-cli", model: "gemini-2.5-pro", priority: 2 },
      ],
      failoverPolicy: {
        enabled: true,
        maxFailoversPerTurn: 2,
        cooldownMs: 30_000,
        failureThreshold: 2,
      },
    });

    const sess = orchestrator.createSession({ botId: bot.id });
    return { coreDb, eventBus, orchestrator, bot, sess };
  }

  it("persists fallbackProviders and failoverPolicy inside existing bots.config_json without DB migrations", () => {
    const { orchestrator, bot } = setupTestCluster();
    const fetched = orchestrator.getBot(bot.id)!;
    expect(fetched.fallbackProviders).toEqual([
      { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
      { provider: "gemini-cli", model: "gemini-2.5-pro", priority: 2 },
    ]);
    expect(fetched.failoverPolicy?.enabled).toBe(true);
    expect(fetched.failoverPolicy?.maxFailoversPerTurn).toBe(2);
    expect(fetched.failoverPolicy?.failureThreshold).toBe(2);

    // Updating unrelated fields preserves failover config
    const updatedName = orchestrator.updateBot(bot.id, { description: "Updated desc" })!;
    expect(updatedName.fallbackProviders).toHaveLength(2);
    expect(updatedName.failoverPolicy?.enabled).toBe(true);

    // Clearing via null works cleanly
    const cleared = orchestrator.updateBot(bot.id, {
      fallbackProviders: null,
      failoverPolicy: null,
    })!;
    expect(cleared.fallbackProviders).toBeUndefined();
    expect(cleared.failoverPolicy).toBeUndefined();

    // Pure parse/merge helpers preserve existing keys
    const merged = mergeBotFailoverConfig(JSON.stringify({ slug: "custom", skillPacks: ["core"] }), {
      fallbackProviders: [{ provider: "claude-code-acp", model: "claude-sonnet-4-6" }],
      failoverPolicy: { enabled: true },
    });
    expect(merged.slug).toBe("custom");
    const reparsed = parseBotFailoverConfig(merged);
    expect(reparsed.fallbackProviders).toHaveLength(1);
    expect(reparsed.failoverPolicy?.enabled).toBe(true);
  });

  it("executes automatic same_turn_retry when mutatingToolCalls === 0 and retryable error occurs", () => {
    const { coreDb, orchestrator, sess } = setupTestCluster();

    const receipt = orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-1",
      sessionId: sess.id,
      userPrompt: "Inspect README and summarize",
    });

    // Only a read-only tool runs before 429 rate limit
    orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_start",
        callId: "tc_ro_1",
        name: "read_file",
        input: { path: "README.md" },
        toolCategory: "file_read",
      },
    });
    expect(orchestrator.getRunMutatingToolCallCount(receipt.runId)).toBe(0);

    const decision = orchestrator.evaluateTurnFailover({
      sessionId: sess.id,
      runId: receipt.runId,
      errorClass: "rate_limit",
      retryableForFailover: true,
      errorMessage: "HTTP 429 Too Many Requests",
      failoverAttemptInTurn: 0,
    });
    expect(decision.action).toBe("same_turn_retry");
    if (decision.action !== "same_turn_retry") return;
    expect(decision.target.provider).toBe("claude-code-acp");
    expect(decision.target.model).toBe("claude-sonnet-4-6");
    expect(decision.payload.mode).toBe("same_turn_retry");
    expect(decision.payload.mutatingToolCalls).toBe(0);

    const applied = orchestrator.applyFailoverTransition({
      sessionId: sess.id,
      failedRunId: receipt.runId,
      decision,
    });
    expect(applied.mode).toBe("same_turn_retry");
    expect(applied.session.provider).toBe("claude-code-acp");
    expect(applied.session.model).toBe("claude-sonnet-4-6");
    expect(applied.session.effort).toBe("high");
    expect(applied.session.turnCount).toBe(1); // same turn, not incremented
    expect(applied.session.generation).toBe(receipt.generation + 1);
    expect(applied.retryRunId).toBeTruthy();

    // Old outbox retired, new pending turn outbox enqueued for fallback provider
    const oldOutbox = coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE run_id = ?")
      .get(receipt.runId) as { status: string };
    expect(oldOutbox.status).toBe("retired");

    const newOutbox = coreDb.db
      .prepare("SELECT status, payload_json FROM outbox_effects WHERE run_id = ?")
      .get(applied.retryRunId!) as { status: string; payload_json: string };
    expect(newOutbox.status).toBe("pending");
    const newPayload = JSON.parse(newOutbox.payload_json) as { provider: string; model: string; userPrompt: string };
    expect(newPayload.provider).toBe("claude-code-acp");
    expect(newPayload.model).toBe("claude-sonnet-4-6");
    expect(newPayload.userPrompt).toBe("Inspect README and summarize");

    // Durable provider_failover event recorded
    const events = orchestrator.listSessionEvents(sess.id);
    const failoverEvt = events.find((e) => e.kind === "provider_failover");
    expect(failoverEvt).toBeTruthy();
    expect((failoverEvt?.payload as { mode: string }).mode).toBe("same_turn_retry");
  });

  it("enforces strict Zero-Mutation Gate: mutatingToolCalls > 0 NEVER replays, switches with next_turn_handoff", () => {
    const { coreDb, orchestrator, sess } = setupTestCluster();

    const receipt = orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-mutate",
      sessionId: sess.id,
      userPrompt: "Edit config and run tests",
    });

    // Mutating file edit occurs during the turn
    orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_start",
        callId: "tc_edit_1",
        name: "edit_file",
        input: { path: "src/app.ts" },
        toolCategory: "file_edit",
      },
    });
    expect(orchestrator.getRunMutatingToolCallCount(receipt.runId)).toBe(1);

    const decision = orchestrator.evaluateTurnFailover({
      sessionId: sess.id,
      runId: receipt.runId,
      errorClass: "service_unavailable",
      retryableForFailover: true,
      errorMessage: "HTTP 503 Service Unavailable",
      failoverAttemptInTurn: 0,
    });
    expect(decision.action).toBe("next_turn_handoff");
    if (decision.action !== "next_turn_handoff") return;
    expect(decision.payload.mode).toBe("next_turn_handoff");
    expect(decision.payload.mutatingToolCalls).toBe(1);

    const outboxBefore = (
      coreDb.db.prepare("SELECT COUNT(*) AS cnt FROM outbox_effects WHERE session_id = ?").get(sess.id) as {
        cnt: number;
      }
    ).cnt;

    const applied = orchestrator.applyFailoverTransition({
      sessionId: sess.id,
      failedRunId: receipt.runId,
      decision,
    });
    expect(applied.mode).toBe("next_turn_handoff");
    expect(applied.retryRunId).toBeUndefined();
    expect(applied.session.provider).toBe("claude-code-acp");
    expect(applied.session.model).toBe("claude-sonnet-4-6");
    expect(applied.session.status).toBe("idle");
    expect(applied.session.continuityBrief).toContain("Provider Failover Handoff");
    expect(applied.session.continuityBrief).toContain("1 mutating tool call");

    // ZERO replay outbox effect enqueued
    const outboxAfter = (
      coreDb.db.prepare("SELECT COUNT(*) AS cnt FROM outbox_effects WHERE session_id = ?").get(sess.id) as {
        cnt: number;
      }
    ).cnt;
    expect(outboxAfter).toBe(outboxBefore);
  });

  it("never triggers failover or trips circuit breaker on non-retryable errors", () => {
    const { orchestrator, sess } = setupTestCluster();
    for (const nonRetryable of ["user_abort", "permission_denied", "policy_blocked", "invalid_request"] as const) {
      const decision = orchestrator.evaluateTurnFailover({
        sessionId: sess.id,
        errorClass: nonRetryable,
        retryableForFailover: false,
        errorMessage: `Failed with ${nonRetryable}`,
        mutatingToolCalls: 0,
        failoverAttemptInTurn: 0,
      });
      expect(decision.action).toBe("no_failover");
      if (decision.action === "no_failover") {
        expect(decision.reason).toBe("non_retryable_error");
      }
    }
    expect(orchestrator.getProviderHealth()).toHaveLength(0);
  });

  it("handles circuit breaker open -> half_open -> closed transitions, skips open fallbacks, and enforces exhaustion", () => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000 });
    const target = { nodeId: "node-1", provider: "codex-acp", model: "gpt-5.4" };

    expect(breaker.canUse(target, 1_000)).toEqual({ allowed: true, state: "closed", nextRetryAt: null });

    breaker.recordFailure(target, { errorClass: "rate_limit", message: "429 #1", now: 1_000 });
    expect(breaker.canUse(target, 1_500).state).toBe("closed");

    const opened = breaker.recordFailure(target, { errorClass: "rate_limit", message: "429 #2", now: 2_000 });
    expect(opened.state).toBe("open");
    expect(opened.nextRetryAt).toBe(12_000);
    expect(breaker.canUse(target, 5_000).allowed).toBe(false);

    // After cooldown -> half_open
    const halfOpen = breaker.canUse(target, 12_000);
    expect(halfOpen.allowed).toBe(true);
    expect(halfOpen.state).toBe("half_open");

    // Probe failure immediately re-opens circuit
    const reopened = breaker.recordFailure(target, { errorClass: "service_unavailable", now: 12_100 });
    expect(reopened.state).toBe("open");
    expect(reopened.nextRetryAt).toBe(22_100);

    // After second cooldown, success closes circuit cleanly
    expect(breaker.canUse(target, 22_100).state).toBe("half_open");
    const closed = breaker.recordSuccess(target, 22_200);
    expect(closed.state).toBe("closed");
    expect(closed.consecutiveFailures).toBe(0);

    // Integration: open fallback is skipped in favor of next healthy fallback; exhaustion stops retries
    const { orchestrator, sess } = setupTestCluster();
    const baseNow = 100_000;
    // Trip first fallback (claude-code-acp) open
    orchestrator.recordProviderFailure(
      { nodeId: "node-1", provider: "claude-code-acp", model: "claude-sonnet-4-6" },
      { errorClass: "quota_exhausted", failureThreshold: 2, cooldownMs: 30_000, now: baseNow },
    );
    orchestrator.recordProviderFailure(
      { nodeId: "node-1", provider: "claude-code-acp", model: "claude-sonnet-4-6" },
      { errorClass: "quota_exhausted", failureThreshold: 2, cooldownMs: 30_000, now: baseNow + 100 },
    );

    // Should skip open claude-code-acp and pick gemini-cli
    const skippedDecision = orchestrator.evaluateTurnFailover({
      sessionId: sess.id,
      errorClass: "quota_exhausted",
      retryableForFailover: true,
      errorMessage: "Quota exhausted",
      mutatingToolCalls: 0,
      failoverAttemptInTurn: 0,
      now: baseNow + 200,
    });
    expect(skippedDecision.action).toBe("same_turn_retry");
    if (skippedDecision.action === "same_turn_retry") {
      expect(skippedDecision.target.provider).toBe("gemini-cli");
    }

    // Max attempts exhaustion stops retrying
    const exhausted = orchestrator.evaluateTurnFailover({
      sessionId: sess.id,
      errorClass: "rate_limit",
      retryableForFailover: true,
      errorMessage: "429",
      mutatingToolCalls: 0,
      failoverAttemptInTurn: 2,
      now: baseNow + 300,
    });
    expect(exhausted.action).toBe("no_failover");
    if (exhausted.action === "no_failover") {
      expect(exhausted.reason).toBe("max_attempts_reached");
    }

    // Manual reset clears open circuit
    const resetRes = orchestrator.resetProviderCircuit({ provider: "claude-code-acp" });
    expect(resetRes.resetCount).toBe(1);
    const snap = orchestrator.getProviderHealth({ provider: "claude-code-acp" });
    expect(snap[0]?.state).toBe("closed");
  });

  it("splits hot/cold ACP extension events, deduplicates identical snapshots, redacts secrets, and enforces 8 KiB cap", () => {
    const { eventBus, orchestrator, sess } = setupTestCluster();
    const deltas: unknown[] = [];
    const durables: unknown[] = [];
    eventBus.onDelta((d) => deltas.push(d));
    eventBus.onDurable((d) => durables.push(d));

    // Ephemeral progress -> hot path ONLY (0 durable rows)
    const ephemRes = orchestrator.recordAcpExtension({
      sessionId: sess.id,
      runId: "run_ext",
      generation: sess.generation,
      payload: {
        kind: "compaction_update",
        method: "compaction_update",
        status: "in_progress",
        compactionId: "cmp_1",
        ephemeral: true,
        timestamp: Date.now(),
      },
    });
    expect(ephemRes.accepted).toBe(true);
    expect(ephemRes.persisted).toBe(false);
    expect(ephemRes.ephemeral).toBe(true);
    expect(deltas).toHaveLength(1);
    expect(durables).toHaveLength(0);

    // Durable completion with secret + huge payload -> redacted, <= 8 KiB, persisted once
    const hugePayload = {
      kind: "compaction_update" as const,
      method: "compaction_update",
      status: "completed",
      compactionId: "cmp_1",
      tokensBefore: 140_000,
      tokensAfter: 22_000,
      data: {
        authorization: "Bearer secret_token_1234567890",
        padding: "A".repeat(20_000),
      },
      timestamp: Date.now(),
    };
    const dur1 = orchestrator.recordAcpExtension({
      sessionId: sess.id,
      runId: "run_ext",
      generation: sess.generation,
      payload: hugePayload,
    });
    expect(dur1.persisted).toBe(true);
    expect(durables).toHaveLength(1);

    // Duplicate identical snapshot -> deduplicated, no second SQLite row
    const dur2 = orchestrator.recordAcpExtension({
      sessionId: sess.id,
      runId: "run_ext",
      generation: sess.generation,
      payload: hugePayload,
    });
    expect(dur2.persisted).toBe(false);
    expect(dur2.deduplicated).toBe(true);

    const storedEvents = orchestrator
      .listSessionEvents(sess.id)
      .filter((e) => e.kind === "acp_extension");
    expect(storedEvents).toHaveLength(1);
    const storedJson = JSON.stringify(storedEvents[0]!.payload);
    expect(storedJson).not.toContain("secret_token_1234567890");
    expect(Buffer.byteLength(storedJson, "utf8")).toBeLessThanOrEqual(
      ACP_EXTENSION_MAX_PAYLOAD_BYTES + 64,
    );
    expect((storedEvents[0]!.payload as { truncated?: boolean }).truncated).toBe(true);
  });

  it("clears currentModeId & extraConfigOptions on cross-provider switchModel and guards against empty or invalid effort", () => {
    const { coreDb, orchestrator, sess } = setupTestCluster();
    coreDb.db
      .prepare(
        "UPDATE sessions SET native_session_ref = ?, current_mode_id = ?, extra_config_options_json = ?, effort = ? WHERE id = ?",
      )
      .run(
        "claude_native_ref_1",
        "acceptEdits",
        JSON.stringify({ fast: "on", ultracode: "on" }),
        "high",
        sess.id,
      );

    // Same-provider switch preserves currentModeId & extraConfigOptions, and ignores empty effort ""
    const sameProvider = orchestrator.switchModel({
      sessionId: sess.id,
      provider: sess.provider,
      model: "gpt-5.4-mini",
      effort: "" as never,
    });
    expect(sameProvider.effort).toBe("high");
    expect(sameProvider.currentModeId).toBe("acceptEdits");
    expect(sameProvider.extraConfigOptions).toEqual({ fast: "on", ultracode: "on" });
    expect(sameProvider.nativeSessionRef).toBe("claude_native_ref_1");

    // Invalid non-empty effort string is rejected cleanly
    expect(() =>
      orchestrator.switchModel({
        sessionId: sess.id,
        model: "gpt-5.4",
        effort: "turbo" as never,
      }),
    ).toThrow(/INVALID_EFFORT|Invalid effort/i);

    // Cross-provider switch clears nativeSessionRef, currentModeId, and extraConfigOptions
    const crossProvider = orchestrator.switchModel({
      sessionId: sess.id,
      provider: "claude-code-acp",
      model: "claude-sonnet-4-6",
      effort: "" as never,
    });
    expect(crossProvider.provider).toBe("claude-code-acp");
    expect(crossProvider.nativeSessionRef).toBeNull();
    expect(crossProvider.currentModeId).toBeNull();
    expect(crossProvider.extraConfigOptions).toEqual({});
    expect(crossProvider.effort).toBe("high");
  });

  it("clears currentModeId & extraConfigOptions, strips stale outbox fields, and clamps effort on cross-provider failover (same_turn_retry & next_turn_handoff)", () => {
    const { coreDb, orchestrator, sess, bot } = setupTestCluster();

    // Advertise target model supportedEfforts on node capabilities (pi-acp only allows off..high, NO xhigh)
    coreDb.db
      .prepare("UPDATE nodes SET capabilities = ? WHERE id = ?")
      .run(
        JSON.stringify({
          acpProviders: ["codex-acp", "claude-code-acp", "pi-acp"],
          providerModels: {
            "claude-code-acp": [
              {
                id: "claude-sonnet-4-6",
                label: "Claude Sonnet 4.6",
                supportedEfforts: ["low", "medium", "high"],
                supportsEffort: true,
              },
            ],
            "pi-acp": [
              {
                id: "anthropic/claude-sonnet-4",
                label: "Claude Sonnet 4 (Pi)",
                supportedEfforts: ["off", "minimal", "low", "medium", "high"],
                supportsEffort: true,
              },
            ],
          },
          osSandbox: "none",
          cow: "none",
          herdrCore: false,
          agentBrowser: false,
        }),
        "node-1",
      );

    // 1. same_turn_retry: stale modeId & extraConfigOptions in DB + outbox_effects must be cleared and effort clamped
    coreDb.db
      .prepare(
        "UPDATE sessions SET effort = ?, current_mode_id = ?, extra_config_options_json = ? WHERE id = ?",
      )
      .run("xhigh", "acceptEdits", JSON.stringify({ fast: "on", ultracode: "on" }), sess.id);

    const turn1 = orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-leak-retry",
      sessionId: sess.id,
      userPrompt: "Run read-only inspection",
      cwd: "/tmp",
    });

    // Simulate outbox payload carrying stale modeId / extraConfigOptions before failover
    const origOutbox = coreDb.db
      .prepare("SELECT id, payload_json FROM outbox_effects WHERE run_id = ?")
      .get(turn1.runId) as { id: string; payload_json: string };
    const origPayload = JSON.parse(origOutbox.payload_json) as Record<string, unknown>;
    coreDb.db
      .prepare("UPDATE outbox_effects SET payload_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          ...origPayload,
          modeId: "acceptEdits",
          extraConfigOptions: { fast: "on", ultracode: "on" },
        }),
        origOutbox.id,
      );

    const retryDecision = orchestrator.evaluateTurnFailover({
      sessionId: sess.id,
      runId: turn1.runId,
      errorClass: "rate_limit",
      retryableForFailover: true,
      errorMessage: "429 Too Many Requests",
      mutatingToolCalls: 0,
      failoverAttemptInTurn: 0,
    });
    expect(retryDecision.action).toBe("same_turn_retry");
    if (retryDecision.action !== "same_turn_retry") return;

    // Force target without explicit effort so inherited xhigh must clamp to target's max ("high")
    const retryApplied = orchestrator.applyFailoverTransition({
      sessionId: sess.id,
      failedRunId: turn1.runId,
      decision: {
        ...retryDecision,
        target: { provider: "claude-code-acp", model: "claude-sonnet-4-6" },
        payload: {
          ...retryDecision.payload,
          toProvider: "claude-code-acp",
          toModel: "claude-sonnet-4-6",
        },
      },
    });
    expect(retryApplied.session.provider).toBe("claude-code-acp");
    expect(retryApplied.session.currentModeId).toBeNull();
    expect(retryApplied.session.extraConfigOptions).toEqual({});
    expect(retryApplied.session.effort).toBe("high");

    const retryOutbox = coreDb.db
      .prepare("SELECT payload_json FROM outbox_effects WHERE run_id = ?")
      .get(retryApplied.retryRunId!) as { payload_json: string };
    const retryPayload = JSON.parse(retryOutbox.payload_json) as Record<string, unknown>;
    expect(retryPayload.provider).toBe("claude-code-acp");
    expect(retryPayload.effort).toBe("high");
    expect(retryPayload.modeId).toBeUndefined();
    expect(retryPayload.extraConfigOptions).toBeUndefined();

    // 2. next_turn_handoff: mutatingToolCalls > 0 must ALSO clear currentModeId & extraConfigOptions and clamp effort
    const sess2 = orchestrator.createSession({ botId: bot.id });
    coreDb.db
      .prepare(
        "UPDATE sessions SET effort = ?, current_mode_id = ?, extra_config_options_json = ?, native_session_ref = ? WHERE id = ?",
      )
      .run(
        "xhigh",
        "acceptEdits",
        JSON.stringify({ fast: "on" }),
        "codex_native_ref_2",
        sess2.id,
      );
    const turn2 = orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-leak-handoff",
      sessionId: sess2.id,
      userPrompt: "Edit file",
      cwd: "/tmp",
    });
    const handoffDecision = orchestrator.evaluateTurnFailover({
      sessionId: sess2.id,
      runId: turn2.runId,
      errorClass: "service_unavailable",
      retryableForFailover: true,
      errorMessage: "503",
      mutatingToolCalls: 1,
      failoverAttemptInTurn: 0,
    });
    expect(handoffDecision.action).toBe("next_turn_handoff");
    if (handoffDecision.action !== "next_turn_handoff") return;

    const handoffApplied = orchestrator.applyFailoverTransition({
      sessionId: sess2.id,
      failedRunId: turn2.runId,
      decision: {
        ...handoffDecision,
        target: { provider: "pi-acp", model: "anthropic/claude-sonnet-4" },
        payload: {
          ...handoffDecision.payload,
          toProvider: "pi-acp",
          toModel: "anthropic/claude-sonnet-4",
        },
      },
    });
    expect(handoffApplied.session.provider).toBe("pi-acp");
    expect(handoffApplied.session.nativeSessionRef).toBeNull();
    expect(handoffApplied.session.currentModeId).toBeNull();
    expect(handoffApplied.session.extraConfigOptions).toEqual({});
    expect(handoffApplied.session.effort).toBe("high");
  });

  it("normalizes claude-code-acp <-> claude-acp aliases in availableSet matching, dedup, and circuit breaker lookups", () => {
    const breaker = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 30_000 });

    // Node advertises canonical "claude-acp", while fallback target uses legacy alias "claude-code-acp"
    const pickedAlias = selectNextFallbackTarget({
      nodeId: "node-1",
      currentProvider: "codex-acp",
      currentModel: "gpt-5.4",
      fallbackProviders: [
        { provider: "claude-code-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
      ],
      circuitBreaker: breaker,
      availableProvidersOnNode: ["codex-acp", "claude-acp"],
    });
    expect(pickedAlias?.provider).toBe("claude-code-acp");

    // Reverse direction: node advertises "claude-code-acp", fallback target uses "claude-acp"
    const pickedCanonical = selectNextFallbackTarget({
      nodeId: "node-1",
      currentProvider: "codex-acp",
      currentModel: "gpt-5.4",
      fallbackProviders: [
        { provider: "claude-acp", model: "claude-sonnet-4-6", effort: "high", priority: 1 },
      ],
      circuitBreaker: breaker,
      availableProvidersOnNode: ["codex-acp", "claude-code-acp"],
    });
    expect(pickedCanonical?.provider).toBe("claude-acp");

    // Same model across claude-code-acp / claude-acp aliases is deduplicated so it won't fail over to itself
    const deduped = selectNextFallbackTarget({
      nodeId: "node-1",
      currentProvider: "claude-code-acp",
      currentModel: "claude-sonnet-4-6",
      fallbackProviders: [
        { provider: "claude-acp", model: "claude-sonnet-4-6", priority: 1 },
        { provider: "pi-acp", model: "ollama/qwen2.5:32b", effort: "minimal", priority: 2 },
      ],
      circuitBreaker: breaker,
      availableProvidersOnNode: ["claude-acp", "pi-acp"],
    });
    expect(deduped?.provider).toBe("pi-acp");
    expect(deduped?.model).toBe("ollama/qwen2.5:32b");
    expect(deduped?.effort).toBe("minimal");

    // Circuit breaker shares state across claude-code-acp and claude-acp aliases
    breaker.recordFailure(
      { nodeId: "node-1", provider: "claude-code-acp", model: "claude-opus-4-6" },
      { errorClass: "rate_limit", now: 1_000 },
    );
    breaker.recordFailure(
      { nodeId: "node-1", provider: "claude-acp", model: "claude-opus-4-6" },
      { errorClass: "rate_limit", now: 2_000 },
    );
    expect(
      breaker.canUse({ nodeId: "node-1", provider: "claude-acp", model: "claude-opus-4-6" }, 3_000)
        .allowed,
    ).toBe(false);
    expect(breaker.listSnapshots({ provider: "claude-acp" })).toHaveLength(1);
    expect(breaker.reset({ provider: "claude-acp" }).resetCount).toBe(1);
  });
});
