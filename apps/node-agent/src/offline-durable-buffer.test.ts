import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { NodeAgent } from "./index.js";

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface ControlledTurnHandle {
  runId: string;
  emit: (event: CanonicalTurnEvent) => void;
  finish: () => void;
  fail: (err: Error) => void;
}

describe("Fix 2A E2E: NodeAgent offline durable event buffer survives Hub restart without losing terminal done/error", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleanup
      }
    }
  });

  it("buffers durable events + done while Hub restarts, drops ephemeral deltas, and reconciles cleanly to idle/succeeded without duplicates", async () => {
    const workRoot = join(tmpdir(), `nous-fix2a-done-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    mkdirSync(workRoot, { recursive: true });
    cleanups.push(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    // Boot Hub #1 on an ephemeral port, then remember its exact port for Hub #2 restart!
    const hub1 = new HubServer({
      dbPath,
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken: "nous_fix2a_token",
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
    });
    const info1 = await hub1.start();
    const hubPort = info1.port;
    let activeHub: HubServer | null = hub1;
    cleanups.push(async () => {
      if (activeHub) {
        await activeHub.stop();
        activeHub = null;
      }
    });

    const agent = new NodeAgent({
      nodeId: "node-buffer-1",
      name: "Buffer Node",
      hubWsUrl: info1.localWsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      reconnectBaseDelayMs: 50,
      herdrStatusWatcherOptions: { enabled: false },
    });

    const turnHandles: ControlledTurnHandle[] = [];
    const fakeAdapter = {
      acpPermissionPolicy: "auto_l1" as const,
      sandboxAllowWriteDirs: [],
      runTurn: async (params: { runId: string; onEvent: (ev: CanonicalTurnEvent) => void }) => {
        return await new Promise<void>((resolveTurn, rejectTurn) => {
          turnHandles.push({
            runId: params.runId,
            emit: params.onEvent,
            finish: () => resolveTurn(),
            fail: (err) => rejectTurn(err),
          });
        });
      },
      steer: async () => ({ delivered: false, mode: "not_running" as const }),
      forkSession: async () => ({ strategy: "continuity_brief" as const, nativeSessionRef: null }),
      evictIdleWorkersForPath: async () => undefined,
      dispose: async () => undefined,
    };
    (agent as unknown as { adapters: Map<string, unknown> }).adapters.set(
      "controlled-acp",
      fakeAdapter,
    );

    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub1.orchestrator.createBot({
      name: "buffer-bot",
      defaultNodeId: "node-buffer-1",
      defaultProvider: "controlled-acp",
      defaultModel: "mock-m1",
      homeDir: workRoot,
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });

    const receipt = hub1.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-offline-done-1",
      sessionId: sess.id,
      cwd: workRoot,
      userPrompt: "Finish while Hub restarts",
    });

    // Wait for turn to start on NodeAgent
    const turn = await waitFor(() => turnHandles[0]);
    expect(turn.runId).toBe(receipt.runId);

    // Emit one durable tool_start while Hub #1 is still online
    turn.emit({
      type: "tool_start",
      callId: "call_before_restart",
      name: "read_file",
      input: { path: "README.md" },
    });
    await waitFor(() =>
      hub1.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .some((e) => e.kind === "tool_call"),
    );

    // Stop Hub #1 (simulating Hub restart) and wait until NodeAgent disconnects
    await hub1.stop();
    activeHub = null;
    await waitFor(() => (!agent.isConnected ? true : null));

    // While Hub is OFFLINE, emit ephemeral deltas (must be dropped) + durable tool_end, usage, and terminal done!
    turn.emit({ type: "text_delta", text: "ephemeral chunk 1 " });
    turn.emit({ type: "thinking_delta", text: "ephemeral thinking" });
    turn.emit({
      type: "step_usage",
      inputTokens: 50,
      cachedTokens: 0,
      uncachedInputTokens: 50,
      outputTokens: 10,
      currentContextTokens: 60,
    });
    turn.emit({
      type: "tool_end",
      callId: "call_before_restart",
      output: "file contents ok",
      isError: false,
      durationMs: 35,
    });
    turn.emit({
      type: "usage",
      inputTokens: 120,
      cachedTokens: 20,
      outputTokens: 45,
      peakContextTokens: 145,
    });
    turn.emit({
      type: "done",
      finalText: "Completed cleanly during Hub restart!",
    });
    turn.finish();

    // Wait until NodeAgent finishes the active run (removed from activeRuns, retained in offline buffer)
    await waitFor(() => (agent.listActiveRuns().length === 0 ? true : null));

    // Restart Hub #2 on the SAME SQLite DB & port!
    const hub2 = new HubServer({
      port: hubPort,
      dbPath,
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken: "nous_fix2a_token",
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
    });
    await hub2.start();
    activeHub = hub2;

    // Wait for NodeAgent to auto-reconnect and complete registration
    await waitFor(() => (agent.isConnected ? true : null), 10_000);

    // Verify Hub #2 ingested buffered durable events BEFORE reconcileNodeRuns() retired the run!
    const finalSess = hub2.orchestrator.getSession(sess.id);
    const finalJob = hub2.orchestrator.getJob(receipt.jobId);
    expect(finalSess?.status).toBe("idle");
    expect(finalJob?.state).toBe("succeeded");

    const events = hub2.orchestrator.listSessionEvents(sess.id, { tail: 50 });
    const toolCalls = events.filter((e) => e.kind === "tool_call");
    const toolResults = events.filter((e) => e.kind === "tool_result");
    const finals = events.filter((e) => e.kind === "assistant_final");
    const interruptedEvents = events.filter(
      (e) =>
        e.kind === "job_state" &&
        (e.payload as { state?: string } | undefined)?.state === "interrupted_unknown",
    );

    expect(toolCalls).toHaveLength(1);
    expect(toolResults).toHaveLength(1);
    expect(finals).toHaveLength(1);
    expect((finals[0]?.payload as { finalText?: string })?.finalText).toBe(
      "Completed cleanly during Hub restart!",
    );
    expect(interruptedEvents).toHaveLength(0);

    // Verify offline buffer is now empty (no memory leak) and subsequent events/reconnects do not duplicate
    const bufferedCount = (agent as unknown as { bufferedRuns: Map<string, unknown> }).bufferedRuns.size;
    expect(bufferedCount).toBe(0);

    // Second turn: verify offline terminal `error` event is ALSO preserved instead of `interrupted_unknown`
    const receipt2 = hub2.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-offline-err-2",
      sessionId: sess.id,
      cwd: workRoot,
      userPrompt: "Fail while Hub restarts",
    });
    const turn2 = await waitFor(() => turnHandles[1]);
    expect(turn2.runId).toBe(receipt2.runId);
    // Emit a tool_start and confirm Hub #2 ingested it (ensuring session.run_turn RPC ACK finished)
    turn2.emit({
      type: "tool_start",
      callId: "call_turn2_before_restart",
      name: "run_command",
      input: { cmd: "echo hi" },
    });
    await waitFor(() =>
      hub2.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .some(
          (e) =>
            e.kind === "tool_call" &&
            (e.payload as { callId?: string } | undefined)?.callId === "call_turn2_before_restart",
        ),
    );

    await hub2.stop();
    activeHub = null;
    await waitFor(() => (!agent.isConnected ? true : null));

    turn2.fail(new Error("provider crashed mid-restart"));
    await waitFor(() => (agent.listActiveRuns().length === 0 ? true : null));

    const hub3 = new HubServer({
      port: hubPort,
      dbPath,
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken: "nous_fix2a_token",
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
    });
    await hub3.start();
    activeHub = hub3;

    await waitFor(() => (agent.isConnected ? true : null), 10_000);

    const errSess = hub3.orchestrator.getSession(sess.id);
    const errJob = hub3.orchestrator.getJob(receipt2.jobId);
    expect(errSess?.status).toBe("idle");
    expect(errJob?.state).toBe("failed");
    expect(errJob?.errorText).toContain("provider crashed mid-restart");

    const errEvents = hub3.orchestrator
      .listSessionEvents(sess.id, { tail: 20 })
      .filter((e) => e.kind === "error");
    expect(errEvents).toHaveLength(1);
  });
});
