import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { HubServer } from "@nous/hub";
import type { ApprovalDecision, CanonicalTurnEvent, OutboundResponse } from "@nous/protocol";
import { NodeAgent } from "./index.js";

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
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

interface ApprovalRequestInput {
  kind?: string;
  title: string;
  rawInput?: unknown;
}

interface ControlledApprovalTurnHandle {
  runId: string;
  emit: (event: CanonicalTurnEvent) => void;
  requestPermission: (req: ApprovalRequestInput) => Promise<ApprovalDecision>;
  finish: () => void;
  fail: (err: Error) => void;
}

describe("P0 E2E: Reconcile pendingApprovals across WS disconnects and Hub restarts without duplicates", () => {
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

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  function installControlledApprovalAdapter(agent: NodeAgent): ControlledApprovalTurnHandle[] {
    const handles: ControlledApprovalTurnHandle[] = [];
    const fakeAdapter = {
      acpPermissionPolicy: "auto_l1" as const,
      sandboxAllowWriteDirs: [],
      runTurn: async (params: {
        runId: string;
        onEvent: (ev: CanonicalTurnEvent) => void;
        onApprovalRequest: (req: ApprovalRequestInput) => Promise<ApprovalDecision>;
      }) => {
        return await new Promise<void>((resolveTurn, rejectTurn) => {
          handles.push({
            runId: params.runId,
            emit: params.onEvent,
            requestPermission: params.onApprovalRequest,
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
    return handles;
  }

  it("replays pendingApprovals created while WS was dropped/Hub restarted, persists approval_req on reconnect, and unblocks via REST resolve", async () => {
    const workRoot = makeTempDir("nous-appr-reconnect-drop");
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    const apiToken = "nous_appr_reconnect_token_1";

    const hub1 = new HubServer({
      dbPath,
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken,
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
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
      nodeId: "node-appr-reconcile-1",
      name: "Approval Reconcile Node",
      hubWsUrl: info1.localWsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      reconnectBaseDelayMs: 50,
      herdrStatusWatcherOptions: { enabled: false },
    });
    const turnHandles = installControlledApprovalAdapter(agent);
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub1.orchestrator.createBot({
      name: "approval-bot",
      defaultNodeId: "node-appr-reconcile-1",
      defaultProvider: "controlled-acp",
      defaultModel: "mock-m1",
      permissionMode: "ask",
      homeDir: workRoot,
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });

    const receipt = hub1.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-appr-offline-1",
      sessionId: sess.id,
      cwd: workRoot,
      userPrompt: "Run a high-risk command after WS drops",
    });

    const turn = await waitFor(() => turnHandles[0]);
    expect(turn.runId).toBe(receipt.runId);

    // Emit one event so session.run_turn RPC ACK is guaranteed complete before dropping WS
    turn.emit({
      type: "tool_start",
      callId: "call_pre_drop",
      name: "read_file",
      input: { path: "README.md" },
    });
    await waitFor(() =>
      hub1.orchestrator
        .listSessionEvents(sess.id, { tail: 20 })
        .some((e) => e.kind === "tool_call"),
    );

    // Stop Hub #1 (dropping NodeAgent WS) BEFORE mock ACP invokes requestPermission
    await hub1.stop();
    activeHub = null;
    await waitFor(() => !agent.isConnected);

    // Invoke L2 permission request while WS is down
    const decisionPromise = turn.requestPermission({
      kind: "execute",
      title: "Run sudo apt-get update",
      rawInput: { command: "sudo apt-get update" },
    });

    // Wait briefly to confirm approval is queued locally on NodeAgent
    await new Promise((r) => setTimeout(r, 40));

    // Restart Hub #2 on the SAME SQLite DB & port
    const hub2 = new HubServer({
      port: hubPort,
      dbPath,
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken,
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const info2 = await hub2.start();
    activeHub = hub2;

    // Wait for NodeAgent to auto-reconnect and register with pendingApprovals
    await waitFor(() => agent.isConnected, 10_000);

    // Hub #2 MUST have persisted approval_req immediately upon node.register!
    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };
    const approvalsResp = await fetch(
      `${info2.baseUrl}/api/v1/approvals?sessionId=${encodeURIComponent(sess.id)}`,
      { headers: authHeaders },
    );
    expect(approvalsResp.status).toBe(200);
    const approvalsBody = (await approvalsResp.json()) as {
      approvals: Array<{ approvalId: string; sessionId: string; toolName: string; summary: string }>;
    };
    expect(approvalsBody.approvals).toHaveLength(1);
    const pendingApproval = approvalsBody.approvals[0]!;
    expect(pendingApproval.sessionId).toBe(sess.id);
    expect(pendingApproval.summary).toContain("sudo apt-get update");
    expect(hub2.orchestrator.getSession(sess.id)?.status).toBe("awaiting_approval");
    expect(hub2.orchestrator.getJob(receipt.jobId)?.state).toBe("waiting_approval");

    // Resolve via POST /api/v1/approvals/:id/resolve -> unblocks the turn!
    const resolveResp = await fetch(
      `${info2.baseUrl}/api/v1/approvals/${encodeURIComponent(pendingApproval.approvalId)}/resolve`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: sess.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      },
    );
    expect(resolveResp.status).toBe(200);

    const decision = await decisionPromise;
    expect(decision).toBe("allow_once");

    turn.emit({ type: "done", finalText: "Approved after reconnect and finished!" });
    turn.finish();

    await waitFor(() => hub2.orchestrator.getSession(sess.id)?.status === "idle");
    expect(hub2.orchestrator.getJob(receipt.jobId)?.state).toBe("succeeded");
  }, 20_000);

  it("strictly deduplicates already-recorded pending approvals across WS bounces (1 approval record, 0 duplicate events/UI alerts/IM cards)", async () => {
    const workRoot = makeTempDir("nous-appr-reconnect-dedup");
    const keyDir = join(workRoot, "keys");
    const apiToken = "nous_appr_dedup_token_2";

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken,
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Register mock IM channel adapter to count outgoing approval cards
    const sentImCards: OutboundResponse[] = [];
    const mockChannel: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: false,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async (msg) => {
        sentImCards.push(msg);
        return { externalMessageId: `msg_${sentImCards.length}` };
      },
    };
    hub.registerChannel(mockChannel);

    // Connect UI WS to count durable approval_req alerts
    const uiApprovalEvents: unknown[] = [];
    const uiWs = new WebSocket(`ws://127.0.0.1:${info.port}/ws/ui`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    uiWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as {
        scope?: string;
        event?: { kind?: string };
      };
      if (msg.scope === "durable" && msg.event?.kind === "approval_req") {
        uiApprovalEvents.push(msg.event);
      }
    });
    cleanups.push(() => uiWs.close());
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    const agent = new NodeAgent({
      nodeId: "node-appr-dedup-1",
      name: "Approval Dedup Node",
      hubWsUrl: info.localWsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      reconnectBaseDelayMs: 40,
      herdrStatusWatcherOptions: { enabled: false },
    });
    const turnHandles = installControlledApprovalAdapter(agent);
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "dedup-bot",
      defaultNodeId: "node-appr-dedup-1",
      defaultProvider: "controlled-acp",
      defaultModel: "mock-m1",
      permissionMode: "ask",
      homeDir: workRoot,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.upsertChannelBinding("mock-im", "chat-1", sess.id, {
      conversationKey: "chat-1",
    });

    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-appr-dedup-1",
      sessionId: sess.id,
      cwd: workRoot,
      userPrompt: "Trigger approval then bounce WS",
    });

    const turn = await waitFor(() => turnHandles[0]);

    // Trigger approval while WS is ONLINE
    const decisionPromise = turn.requestPermission({
      kind: "execute",
      title: "Run git reset --hard HEAD~1",
      rawInput: { command: "git reset --hard HEAD~1" },
    });

    // Wait for Hub to persist approval_req, push UI alert, and send 1 IM card
    await waitFor(() => hub.orchestrator.listPendingApprovals().length === 1);
    await waitFor(() => uiApprovalEvents.length === 1);
    await waitFor(() => sentImCards.length === 1);

    // Bounce NodeAgent WS twice while the approval is still pending
    for (let i = 0; i < 2; i++) {
      const sock = (agent as unknown as { ws: WebSocket | null }).ws;
      expect(sock).not.toBeNull();
      sock!.terminate();
      await waitFor(() => !agent.isConnected);
      await waitFor(() => agent.isConnected, 10_000);
    }

    // Give outbox & WS event loop time to flush any erroneous duplicate events
    await new Promise((r) => setTimeout(r, 120));

    const approvalReqEvents = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 50 })
      .filter((e) => e.kind === "approval_req");
    expect(approvalReqEvents).toHaveLength(1);
    expect(hub.orchestrator.listPendingApprovals()).toHaveLength(1);
    expect(uiApprovalEvents).toHaveLength(1);
    expect(sentImCards).toHaveLength(1);

    // Resolve and finish cleanly
    const pending = hub.orchestrator.listPendingApprovals()[0]!;
    const resolveResp = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(pending.approvalId)}/resolve`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: sess.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      },
    );
    expect(resolveResp.status).toBe(200);
    expect(await decisionPromise).toBe("allow_once");

    turn.emit({ type: "done", finalText: "Done without duplicates!" });
    turn.finish();
    await waitFor(() => hub.orchestrator.getSession(sess.id)?.status === "idle");
  }, 20_000);

  it("does not reopen an approval already resolved while node was offline and drains queued policy.approval_resolve on reconnect", async () => {
    const workRoot = makeTempDir("nous-appr-resolved-offline");
    const keyDir = join(workRoot, "keys");
    const apiToken = "nous_appr_offline_resolve_token_3";

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      apiToken,
      outboxPollMs: 25,
      lifecycleResumeDelayMs: 0,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const agent = new NodeAgent({
      nodeId: "node-appr-offline-res-1",
      name: "Approval Offline Resolve Node",
      hubWsUrl: info.localWsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      reconnectBaseDelayMs: 250,
      herdrStatusWatcherOptions: { enabled: false },
    });
    const turnHandles = installControlledApprovalAdapter(agent);
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "offline-res-bot",
      defaultNodeId: "node-appr-offline-res-1",
      defaultProvider: "controlled-acp",
      defaultModel: "mock-m1",
      permissionMode: "ask",
      homeDir: workRoot,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-appr-offline-res-1",
      sessionId: sess.id,
      cwd: workRoot,
      userPrompt: "Resolve while node disconnected",
    });

    const turn = await waitFor(() => turnHandles[0]);
    const decisionPromise = turn.requestPermission({
      kind: "execute",
      title: "Run sudo systemctl restart app",
      rawInput: { command: "sudo systemctl restart app" },
    });

    await waitFor(() => hub.orchestrator.listPendingApprovals().length === 1);
    const pending = hub.orchestrator.listPendingApprovals()[0]!;

    // Drop Node WS
    const sock = (agent as unknown as { ws: WebSocket | null }).ws;
    sock!.terminate();
    await waitFor(() => !agent.isConnected && !hub.isNodeConnected("node-appr-offline-res-1"));

    // Resolve while node is disconnected
    const resolveResp = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(pending.approvalId)}/resolve`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: sess.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      },
    );
    expect(resolveResp.status).toBe(200);

    // Wait for node to reconnect (it reports pendingApprovals=[pending] before receiving policy.approval_resolve!)
    await waitFor(() => agent.isConnected, 10_000);
    expect(await decisionPromise).toBe("allow_once");

    // Approval must NOT have been reopened or duplicated
    expect(hub.orchestrator.listPendingApprovals()).toHaveLength(0);
    const approvalReqs = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 50 })
      .filter((e) => e.kind === "approval_req");
    expect(approvalReqs).toHaveLength(1);

    turn.emit({ type: "done", finalText: "Resolved offline and completed!" });
    turn.finish();
    await waitFor(() => hub.orchestrator.getSession(sess.id)?.status === "idle");
  }, 20_000);
});
