import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("@nous/hub Delegation Parent Wakeup Control (End-to-End)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const dirs: string[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  }

  async function startHub() {
    const dir = makeDir("nous-hub-wakeup-ctrl");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      apiToken: "test-wakeup-token",
      outboxPollMs: 60_000,
    });
    await hub.start();
    cleanups.push(() => hub.stop());
    hub.orchestrator.upsertNode({
      id: "node-local",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-local",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    const coordinator = hub.orchestrator.createBot({
      name: "coordinator-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    const worker = hub.orchestrator.createBot({
      name: "worker-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    const headers = {
      authorization: "Bearer test-wakeup-token",
      "content-type": "application/json",
    };
    return {
      dir,
      hub,
      coordinator,
      worker,
      baseUrl: `http://127.0.0.1:${hub.port}`,
      headers,
    };
  }

  function finishRun(
    hub: HubServer,
    sessionId: string,
    runId: string,
    text = "Completed.",
    generation = 1,
  ) {
    hub.orchestrator.ingestTurnEvent({
      sessionId,
      runId,
      generation,
      event: { type: "done", finalText: text },
    });
  }

  function failRun(
    hub: HubServer,
    sessionId: string,
    runId: string,
    message = "Boom",
    generation = 1,
  ) {
    hub.orchestrator.ingestTurnEvent({
      sessionId,
      runId,
      generation,
      event: { type: "error", code: "EXEC_FAILED", message, retryable: true },
    });
  }

  it("wakes parent on delegated Turn 1, suppresses direct owner Turn 2 & owner-spawned continuations, and resumes waking on re-delegation or nous_session_send", async () => {
    const { dir, hub, coordinator, worker, baseUrl, headers } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: coordinator.id, title: "Parent" });

    // 1. Delegated Turn 1 via nous_bot_delegate -> wakes parent on completion
    const delRes = await hub.tools.invokeTool(parent.id, "nous_bot_delegate", {
      targetBot: worker.id,
      prompt: "Implement feature X",
      cwd: dir,
    });
    expect(delRes.ok).toBe(true);
    const delOut = delRes.result as { childSessionId: string; runId: string; parentWakeupMode: string };
    expect(delOut.parentWakeupMode).toBe("delegated_only");

    finishRun(hub, delOut.childSessionId, delOut.runId, "Feature X ready.");
    const parentAfterT1 = hub.orchestrator.getSession(parent.id)!;
    expect(parentAfterT1.turnCount).toBe(1);
    const parentRun1 = hub.orchestrator.getActiveRun(parent.id)!;
    expect(parentRun1).toBeTruthy();
    const parentEvents1 = hub.orchestrator.listSessionEvents(parent.id, { tail: 5 });
    expect(parentEvents1.some((e) => e.kind === "child_report")).toBe(true);
    finishRun(hub, parent.id, parentRun1.runId, "Acknowledged T1.");
    expect(hub.orchestrator.getSession(parent.id)?.status).toBe("idle");

    // 2. Direct owner follow-up Turn 2 via HTTP REST -> does NOT wake parent!
    const t2Resp = await fetch(`${baseUrl}/api/v1/sessions/${delOut.childSessionId}/turns`, {
      method: "POST",
      headers: { ...headers, "x-caller-id": "http" },
      body: JSON.stringify({ userPrompt: "Owner direct follow-up question", cwd: dir }),
    });
    expect(t2Resp.status).toBe(202);
    const t2Body = (await t2Resp.json()) as { runId: string };

    // While owner Turn 2 is running, parent MUST stay idle (NOT waiting_delegation)
    const parentDerivedDuringOwner = hub.orchestrator.computeSessionDerivedState(parent.id);
    expect(parentDerivedDuringOwner?.derivedState).toBe("idle");
    expect(parentDerivedDuringOwner?.activeDelegationsCount).toBe(0);

    finishRun(hub, delOut.childSessionId, t2Body.runId, "Direct answer to owner.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
    expect(hub.orchestrator.getSession(parent.id)?.status).toBe("idle");
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);

    // 3. Owner follow-up Turn 2 triggers cron:* wakeup & hub:child_wakeup -> inherits wake_parent = 0 -> parent STILL NOT woken
    const ownerCron = hub.orchestrator.submitTurn({
      callerId: "cron:wk_after_owner",
      requestId: "req-owner-cron",
      sessionId: delOut.childSessionId,
      userPrompt: "Check CI from owner turn",
      cwd: dir,
    });
    finishRun(hub, delOut.childSessionId, ownerCron.runId, "CI green after owner turn.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);

    const ownerGrandchildWake = hub.orchestrator.submitTurn({
      callerId: "hub:child_wakeup",
      requestId: "req-owner-gc-wake",
      sessionId: delOut.childSessionId,
      userPrompt: "[CHILD_REPORT from grandchild] done",
      cwd: dir,
      eventKind: "child_report",
    });
    finishRun(hub, delOut.childSessionId, ownerGrandchildWake.runId, "Handled grandchild for owner.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);

    // 4. Parent re-delegates via targetSessionId -> wake_parent = 1 -> wakes parent again!
    const reDelRes = await hub.tools.invokeTool(parent.id, "nous_bot_delegate", {
      targetBot: worker.id,
      targetSessionId: delOut.childSessionId,
      prompt: "Please polish edge cases",
      cwd: dir,
    });
    expect(reDelRes.ok).toBe(true);
    const reDelOut = reDelRes.result as { runId: string };
    finishRun(hub, delOut.childSessionId, reDelOut.runId, "Edge cases polished.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(2);
    const parentRun2 = hub.orchestrator.getActiveRun(parent.id)!;
    finishRun(hub, parent.id, parentRun2.runId, "Acknowledged T2.");

    // 5. Parent sends follow-up via nous_session_send -> wake_parent = 1 -> wakes parent again!
    const sendRes = await hub.tools.invokeTool(parent.id, "nous_session_send", {
      sessionId: delOut.childSessionId,
      text: "Run final lint check",
      cwd: dir,
    });
    expect(sendRes.ok).toBe(true);
    const sendOut = sendRes.result as { runId: string };
    finishRun(hub, delOut.childSessionId, sendOut.runId, "Lint passed.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(3);
  });

  it("inherits wake_parent = 1 across decision_resume, browser_takeover, cron:*, child_wakeup, HTTP /retry, needs-you-retry, and HTTP /compact on delegated turns", async () => {
    const { dir, hub, coordinator, worker, baseUrl, headers } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: coordinator.id, title: "Parent" });
    const child = hub.orchestrator.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Delegated Continuations",
    });

    // Initial delegated turn fails (leaving wake_parent = 1)
    const t1 = hub.orchestrator.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "cont-t1",
      sessionId: child.id,
      userPrompt: "Initial delegated task",
      cwd: dir,
    });
    failRun(hub, child.id, t1.runId, "Transient error");
    // Drain parent wakeup from failed Turn 1
    const pRun1 = hub.orchestrator.getActiveRun(parent.id)!;
    finishRun(hub, parent.id, pRun1.runId, "Noted error.");

    let expectedParentTurns = 1;

    // Test HTTP /retry (even with Web's x-caller-id: nous-cockpit!)
    const retryResp = await fetch(`${baseUrl}/api/v1/sessions/${child.id}/retry`, {
      method: "POST",
      headers: { ...headers, "x-caller-id": "nous-cockpit" },
      body: JSON.stringify({ cwd: dir }),
    });
    expect(retryResp.status).toBe(202);
    const retryBody = (await retryResp.json()) as { runId: string };
    expect(hub.orchestrator.getJobWakeupInfo(child.id, retryBody.runId)?.wakeParent).toBe(1);
    finishRun(hub, child.id, retryBody.runId, "Retry succeeded.");
    expectedParentTurns += 1;
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(expectedParentTurns);
    finishRun(hub, parent.id, hub.orchestrator.getActiveRun(parent.id)!.runId, "Ack retry.");

    // Test HTTP /compact (even with Web's x-caller-id: nous-cockpit!)
    const compactResp = await fetch(`${baseUrl}/api/v1/sessions/${child.id}/compact`, {
      method: "POST",
      headers: { ...headers, "x-caller-id": "nous-cockpit" },
      body: JSON.stringify({ cwd: dir }),
    });
    expect(compactResp.status).toBe(202);
    const compactBody = (await compactResp.json()) as { runId: string };
    expect(hub.orchestrator.getJobWakeupInfo(child.id, compactBody.runId)?.wakeParent).toBe(1);
    finishRun(hub, child.id, compactBody.runId, "Compacted.");
    expectedParentTurns += 1;
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(expectedParentTurns);
    finishRun(hub, parent.id, hub.orchestrator.getActiveRun(parent.id)!.runId, "Ack compact.");

    // Test continuation callerIds directly
    for (const callerId of [
      "hub:decision_resume",
      "hub:browser_takeover",
      "cron:wk_delegated",
      "hub:child_wakeup",
      "needs-you-retry",
    ]) {
      const turn = hub.orchestrator.submitTurn({
        callerId,
        requestId: `cont-${callerId}`,
        sessionId: child.id,
        userPrompt: `Continue via ${callerId}`,
        cwd: dir,
      });
      expect(hub.orchestrator.getJobWakeupInfo(child.id, turn.runId)?.wakeParent).toBe(1);
      finishRun(hub, child.id, turn.runId, `Finished ${callerId}.`);
      expectedParentTurns += 1;
      expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(expectedParentTurns);
      finishRun(hub, parent.id, hub.orchestrator.getActiveRun(parent.id)!.runId, "Ack.");
    }
  });

  it("supports nous_bot_delegate({ wakeParentOnComplete: false }) for silent one-way handoffs (both new and reused sessions)", async () => {
    const { dir, hub, coordinator, worker } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: coordinator.id, title: "Parent" });

    // 1. New child with wakeParentOnComplete: false -> created with parentWakeupMode: "muted"
    const handoffRes = await hub.tools.invokeTool(parent.id, "nous_bot_delegate", {
      targetBot: worker.id,
      prompt: "Fire-and-forget cleanup",
      cwd: dir,
      wakeParentOnComplete: false,
    });
    expect(handoffRes.ok).toBe(true);
    const handoffOut = handoffRes.result as {
      childSessionId: string;
      runId: string;
      parentWakeupMode: string;
    };
    expect(handoffOut.parentWakeupMode).toBe("muted");
    expect(hub.orchestrator.getSession(handoffOut.childSessionId)?.parentWakeupMode).toBe("muted");

    // Parent derivedState MUST NOT be stuck in waiting_delegation while muted child runs
    const parentDerived = hub.orchestrator.computeSessionDerivedState(parent.id);
    expect(parentDerived?.derivedState).toBe("idle");
    expect(parentDerived?.activeDelegationsCount).toBe(0);

    // Completing Turn 1 does NOT wake parent
    finishRun(hub, handoffOut.childSessionId, handoffOut.runId, "Cleanup finished.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(0);
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);

    // 2. Reusing an existing delegated_only child with wakeParentOnComplete: false suppresses wakeup for that turn
    const regularChild = hub.orchestrator.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Reusable Child",
    });
    const reuseRes = await hub.tools.invokeTool(parent.id, "nous_bot_delegate", {
      targetBot: worker.id,
      targetSessionId: regularChild.id,
      prompt: "Silent follow-up handoff",
      cwd: dir,
      wakeParentOnComplete: false,
    });
    expect(reuseRes.ok).toBe(true);
    const reuseOut = reuseRes.result as { runId: string };
    finishRun(hub, regularChild.id, reuseOut.runId, "Done silently.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(0);
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);
  });

  it("PATCH /api/v1/sessions/:id switches parentWakeupMode across delegated_only/muted/always and broadcasts session_updated over /ws/ui", async () => {
    const { dir, hub, coordinator, worker, baseUrl, headers } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: coordinator.id, title: "Parent" });
    const child = hub.orchestrator.createSession({
      botId: worker.id,
      parentSessionId: parent.id,
      title: "Mode Switch Child",
    });

    // Connect /ws/ui client (attach message handler BEFORE awaiting open!)
    const receivedFrames: Array<{ scope?: string; event?: { kind?: string; sessionId?: string; payload?: Record<string, unknown> } }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/ui?token=test-wakeup-token`);
    cleanups.push(() => ws.close());
    ws.on("message", (raw) => {
      try {
        receivedFrames.push(JSON.parse(raw.toString("utf8")));
      } catch {
        // ignore non-json
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Switch to "always" -> broadcasts session_updated AND direct owner turn now wakes parent!
    const patchAlways = await fetch(`${baseUrl}/api/v1/sessions/${child.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ parentWakeupMode: "always" }),
    });
    expect(patchAlways.status).toBe(200);
    const alwaysData = (await patchAlways.json()) as { session: { parentWakeupMode: string } };
    expect(alwaysData.session.parentWakeupMode).toBe("always");

    await new Promise((r) => setTimeout(r, 30));
    expect(
      receivedFrames.some(
        (f) =>
          f.scope === "durable" &&
          f.event?.kind === "session_updated" &&
          f.event?.sessionId === child.id &&
          f.event?.payload?.parentWakeupMode === "always",
      ),
    ).toBe(true);

    const ownerAlwaysTurn = hub.orchestrator.submitTurn({
      callerId: "http",
      requestId: "always-owner-1",
      sessionId: child.id,
      userPrompt: "Owner turn under always mode",
      cwd: dir,
    });
    finishRun(hub, child.id, ownerAlwaysTurn.runId, "Done in always mode.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
    finishRun(hub, parent.id, hub.orchestrator.getActiveRun(parent.id)!.runId, "Ack always.");

    // Switch to "muted" -> even delegate:* turn does NOT wake parent!
    const patchMuted = await fetch(`${baseUrl}/api/v1/sessions/${child.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ parentWakeupMode: "muted" }),
    });
    expect(patchMuted.status).toBe(200);
    const mutedDelTurn = hub.orchestrator.submitTurn({
      callerId: `delegate:${parent.id}`,
      requestId: "muted-del-1",
      sessionId: child.id,
      userPrompt: "Delegated turn under muted mode",
      cwd: dir,
    });
    finishRun(hub, child.id, mutedDelTurn.runId, "Done in muted mode.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
    expect(hub.orchestrator.peekPendingChildReports(parent.id)).toHaveLength(0);

    // Switch back to "delegated_only" -> direct owner stays quiet, delegated wakes again
    const patchDefault = await fetch(`${baseUrl}/api/v1/sessions/${child.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ parentWakeupMode: "delegated_only" }),
    });
    expect(patchDefault.status).toBe(200);
    const directAgain = hub.orchestrator.submitTurn({
      callerId: "http",
      requestId: "default-owner-1",
      sessionId: child.id,
      userPrompt: "Owner turn back in delegated_only",
      cwd: dir,
    });
    finishRun(hub, child.id, directAgain.runId, "Quiet owner reply.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
  });

  it("never deadlocks an open delegation_batches wait_all barrier when the owner intervenes in an uncompleted child", async () => {
    const { dir, hub, coordinator, worker } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: coordinator.id, title: "Batch Parent" });

    const batchRes = await hub.tools.invokeTool(parent.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all",
      tasks: [
        { targetBot: worker.id, prompt: "Task A", cwd: dir },
        { targetBot: worker.id, prompt: "Task B", cwd: dir },
      ],
    });
    expect(batchRes.ok).toBe(true);
    const batchOut = batchRes.result as {
      batchId: string;
      tasks: Array<{ childSessionId: string; runId: string }>;
    };
    const childA = batchOut.tasks[0]!;
    const childB = batchOut.tasks[1]!;

    // Child A finishes normally -> parent still waits for Child B
    finishRun(hub, childA.childSessionId, childA.runId, "Task A complete.");
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(0);

    // Suppose Child B's delegated run fails or gets cancelled/reset, and Owner directly submits a turn in Child B
    // while Child B is still an uncompleted member of the open wait_all batch:
    hub.coreDb.db
      .prepare("UPDATE sessions SET status = 'idle' WHERE id = ?")
      .run(childB.childSessionId);
    hub.coreDb.db
      .prepare("UPDATE jobs SET state = 'cancelled' WHERE run_id = ?")
      .run(childB.runId);

    const ownerRescueTurn = hub.orchestrator.submitTurn({
      callerId: "http",
      requestId: "rescue-b",
      sessionId: childB.childSessionId,
      userPrompt: "Owner completes Task B directly",
      cwd: dir,
    });
    // Batch deadlock guard keeps wake_parent = 1 for uncompleted open batch child
    expect(hub.orchestrator.getJobWakeupInfo(childB.childSessionId, ownerRescueTurn.runId)?.wakeParent).toBe(1);

    finishRun(hub, childB.childSessionId, ownerRescueTurn.runId, "Task B rescued by owner.");
    // Batch barrier flushes cleanly and wakes parent!
    const batchAfter = hub.orchestrator.getDelegationBatch(batchOut.batchId)!;
    expect(batchAfter.status).toBe("flushed");
    expect(batchAfter.completedSessions).toContain(childA.childSessionId);
    expect(batchAfter.completedSessions).toContain(childB.childSessionId);
    expect(hub.orchestrator.getSession(parent.id)?.turnCount).toBe(1);
  });
});
