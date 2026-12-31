import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import type { ApprovalDecision, CanonicalTurnEvent } from "@nous/protocol";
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

interface ControlledTurnHandle {
  runId: string;
  sessionId: string;
  signal: AbortSignal;
  emit: (event: CanonicalTurnEvent) => void;
  requestPermission: (req: ApprovalRequestInput) => Promise<ApprovalDecision>;
  finish: (finalText?: string) => void;
  fail: (err: Error) => void;
}

interface ControlledAdapterRig {
  handles: ControlledTurnHandle[];
  steers: Array<{ runId: string; text: string }>;
  evictIdleCalls: number;
}

describe("Dual-Generation NodeAgent Graceful Handover E2E", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // best-effort cleanup
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    );
    return dir;
  }

  function installControlledAdapter(agent: NodeAgent): ControlledAdapterRig {
    const rig: ControlledAdapterRig = {
      handles: [],
      steers: [],
      evictIdleCalls: 0,
    };
    const fakeAdapter = {
      acpPermissionPolicy: "auto_l1" as const,
      sandboxAllowWriteDirs: [],
      runTurn: async (params: {
        runId: string;
        sessionId?: string;
        signal: AbortSignal;
        onEvent: (ev: CanonicalTurnEvent) => void;
        onApprovalRequest: (req: ApprovalRequestInput) => Promise<ApprovalDecision>;
      }) => {
        return await new Promise<{ finalText: string }>((resolveTurn, rejectTurn) => {
          params.signal.addEventListener(
            "abort",
            () => rejectTurn(new Error("Turn aborted by signal")),
            { once: true },
          );
          rig.handles.push({
            runId: params.runId,
            sessionId: params.sessionId ?? "",
            signal: params.signal,
            emit: params.onEvent,
            requestPermission: params.onApprovalRequest,
            finish: (finalText = "done") => resolveTurn({ finalText }),
            fail: (err) => rejectTurn(err),
          });
        });
      },
      steer: async (runId: string, text: string) => {
        rig.steers.push({ runId, text });
        return { delivered: true, mode: "native_steer" as const };
      },
      forkSession: async () => ({ strategy: "continuity_brief" as const, nativeSessionRef: null }),
      evictIdleWorkers: async () => {
        rig.evictIdleCalls += 1;
      },
      evictIdleWorkersForPath: async () => undefined,
      dispose: async () => undefined,
    };
    (agent as unknown as { adapters: Map<string, unknown> }).adapters.set(
      "controlled-acp",
      fakeAdapter,
    );
    return rig;
  }

  function openUiWsRecorder(baseUrl: string, token: string) {
    const frames: Array<{ scope?: string; event?: Record<string, unknown> }> = [];
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(wsUrl);
    // Attach message listener BEFORE open to avoid WS immediate-frame race
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(raw.toString("utf-8")) as { scope?: string; event?: Record<string, unknown> });
      } catch {
        // ignore
      }
    });
    const ready = new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    cleanups.push(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
    return { ws, frames, ready };
  }

  it("completes full dual-generation handover with in-flight L2 approval, immediate new primary dispatch, zero offline flap, and clean old exit", async () => {
    const workRoot = makeTempDir("nous-handover-full");
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    const apiToken = "nous_handover_test_token_1";
    const nodeId = "node-handover-1";

    const hub = new HubServer({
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
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const uiRecorder = openUiWsRecorder(info.baseUrl, apiToken);
    await uiRecorder.ready;

    let oldDrainCompleted = false;
    const agentOld = new NodeAgent({
      nodeId,
      name: "Handover Node",
      agentVersion: "0.9.0-old",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      onHandoverDrainComplete: () => {
        oldDrainCompleted = true;
      },
    });
    const rigOld = installControlledAdapter(agentOld);
    cleanups.push(() => agentOld.stop());
    await agentOld.start();

    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      name: "HandoverBot",
      defaultNodeId: nodeId,
      defaultProvider: "controlled-acp",
      defaultModel: "mock-model",
      permissionMode: "ask",
      homeDir: workRoot,
    });

    // 1. Start Turn A on old NodeAgent and hold it on a pending L2 approval
    const sessA = hub.orchestrator.createSession({ botId: bot.id, title: "Turn A (Old Gen)" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-handover-a-1",
      sessionId: sessA.id,
      userPrompt: "Run privileged task on old gen",
      cwd: workRoot,
    });

    const handleA = await waitFor(() => rigOld.handles[0]);
    handleA.emit({ type: "text_delta", text: "Preparing privileged step..." });
    const approvalDecisionPromise = handleA.requestPermission({
      kind: "execute",
      title: "git push --force origin main",
      rawInput: { command: "git push --force origin main" },
    });

    const pendingApproval = await waitFor(() => {
      const list = hub.orchestrator.listPendingApprovals(20);
      return list.find((a) => a.sessionId === sessA.id);
    });
    expect(pendingApproval).toBeTruthy();

    // Verify handover status before drain
    const statusBefore = await (
      await fetch(`${info.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-status`, {
        headers,
      })
    ).json();
    expect(statusBefore).toEqual({
      nodeId,
      primaryConnected: true,
      drainingConnections: 0,
      drainingActiveRunCount: 0,
      primaryActiveRunCount: 1,
    });

    // 2. Call POST /api/v1/nodes/:id/handover-drain
    const drainRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-drain`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "rolling_upgrade" }),
      },
    );
    expect(drainRes.status).toBe(200);
    const drainBody = (await drainRes.json()) as {
      ok: boolean;
      nodeId: string;
      draining: boolean;
      activeRunCount: number;
      activeRunIds: string[];
    };
    expect(drainBody).toEqual({
      ok: true,
      nodeId,
      draining: true,
      activeRunCount: 1,
      activeRunIds: [handleA.runId],
    });
    expect(agentOld.isDrainingForHandover()).toBe(true);
    expect(rigOld.evictIdleCalls).toBeGreaterThanOrEqual(1);

    const statusMidDrain = await (
      await fetch(`${info.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-status`, {
        headers,
      })
    ).json();
    expect(statusMidDrain).toEqual({
      nodeId,
      primaryConnected: false,
      drainingConnections: 1,
      drainingActiveRunCount: 1,
      primaryActiveRunCount: 0,
    });

    // 3. Register new NodeAgent generation with handoverTakeover: true
    const agentNew = new NodeAgent({
      nodeId,
      name: "Handover Node",
      agentVersion: "0.9.1-new",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      handoverTakeover: true,
    });
    const rigNew = installControlledAdapter(agentNew);
    cleanups.push(() => agentNew.stop());
    await agentNew.start();

    // Verify dual-generation status: new primary online, old draining still holds Turn A
    const statusDual = await (
      await fetch(`${info.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-status`, {
        headers,
      })
    ).json();
    expect(statusDual).toEqual({
      nodeId,
      primaryConnected: true,
      drainingConnections: 1,
      drainingActiveRunCount: 1,
      primaryActiveRunCount: 0,
    });

    // Confirm Turn A was NOT falsely retired to interrupted_unknown
    const sessAAfterTakeover = hub.orchestrator.getSession(sessA.id)!;
    expect(sessAAfterTakeover.status).toBe("awaiting_approval");
    expect(hub.orchestrator.getNode(nodeId)?.agentVersion).toBe("0.9.1-new");

    // 4. Dispatch Turn B on Session B -> MUST route IMMEDIATELY to agentNew (primary) while Turn A stays on agentOld
    const sessB = hub.orchestrator.createSession({ botId: bot.id, title: "Turn B (New Gen)" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-handover-b-1",
      sessionId: sessB.id,
      userPrompt: "Execute on new primary immediately",
      cwd: workRoot,
    });

    const handleB = await waitFor(() => rigNew.handles[0]);
    expect(rigOld.handles.length).toBe(1); // Old draining node NEVER received Turn B!
    handleB.emit({ type: "text_delta", text: "Hello from new generation" });
    handleB.emit({ type: "done", finalText: "Hello from new generation" });
    handleB.finish("Hello from new generation");

    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessB.id);
      return s?.status === "idle" ? s : null;
    });

    // 5. Resolve pending L2 approval for Turn A -> routes cleanly to draining agentOld!
    const resolveRes = await fetch(
      `${info.baseUrl}/api/v1/approvals/${encodeURIComponent(pendingApproval.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          sessionId: sessA.id,
          decision: "allow_once",
          resolvedBy: "owner",
        }),
      },
    );
    expect(resolveRes.status).toBe(200);

    const decision = await approvalDecisionPromise;
    expect(decision).toBe("allow_once");

    // Complete Turn A on agentOld
    handleA.emit({ type: "text_delta", text: " Approved and finished on old gen." });
    handleA.emit({ type: "done", finalText: "Approved and finished on old gen." });
    handleA.finish("Approved and finished on old gen.");

    // Wait for Turn A durable completion & clean exit of agentOld
    await waitFor(() => {
      const s = hub.orchestrator.getSession(sessA.id);
      return s?.status === "idle" ? s : null;
    });
    await waitFor(() => oldDrainCompleted);

    // Verify 100% durable events persisted for Turn A and ZERO interrupted_unknown
    const eventsA = hub.orchestrator.listSessionEvents(sessA.id, { tail: 100 });
    expect(
      eventsA.some(
        (e) =>
          e.kind === "assistant_final" &&
          String((e.payload as { finalText?: string }).finalText ?? "").includes(
            "Approved and finished on old gen.",
          ),
      ),
    ).toBe(true);
    expect(
      eventsA.some(
        (e) =>
          e.kind === "job_state" &&
          (e.payload as { state?: string }).state === "interrupted_unknown",
      ),
    ).toBe(false);

    // Verify Hub handover-status converged cleanly to primary-only & ZERO offline flap on /ws/ui
    const statusFinal = await waitFor(async () => {
      const res = await fetch(
        `${info.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/handover-status`,
        { headers },
      );
      const body = (await res.json()) as {
        primaryConnected: boolean;
        drainingConnections: number;
      };
      return body.drainingConnections === 0 ? body : null;
    });
    expect(statusFinal).toEqual({
      nodeId,
      primaryConnected: true,
      drainingConnections: 0,
      drainingActiveRunCount: 0,
      primaryActiveRunCount: 0,
    });
    expect(hub.isNodeConnected(nodeId)).toBe(true);
    expect(hub.orchestrator.getNode(nodeId)?.status).toBe("online");

    const offlineFlaps = uiRecorder.frames.filter(
      (f) =>
        f.scope === "durable" &&
        f.event?.kind === "node_status" &&
        (f.event.payload as { nodeId?: string; status?: string } | undefined)?.nodeId === nodeId &&
        (f.event.payload as { status?: string } | undefined)?.status === "offline",
    );
    expect(offlineFlaps).toHaveLength(0);
  });

  it("supports direct handoverTakeover demotion, routes steer/cancel to draining gen, and preserves close-4000 for normal non-handover reconnects", async () => {
    const workRoot = makeTempDir("nous-handover-direct");
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    const apiToken = "nous_handover_test_token_2";
    const nodeId = "node-handover-2";

    const hub = new HubServer({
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
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let oldDrainDone = false;
    const agentOld = new NodeAgent({
      nodeId,
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      onHandoverDrainComplete: () => {
        oldDrainDone = true;
      },
    });
    const rigOld = installControlledAdapter(agentOld);
    cleanups.push(() => agentOld.stop());
    await agentOld.start();

    const bot = hub.orchestrator.createBot({
      name: "DirectTakeoverBot",
      defaultNodeId: nodeId,
      defaultProvider: "controlled-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
    });
    const sessA = hub.orchestrator.createSession({ botId: bot.id, title: "Active Run" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-direct-a-1",
      sessionId: sessA.id,
      userPrompt: "Long running turn",
      cwd: workRoot,
    });
    const handleA = await waitFor(() => rigOld.handles[0]);

    // Connect new primary directly with handoverTakeover=true (no prior POST /handover-drain)
    const agentNew = new NodeAgent({
      nodeId,
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      handoverTakeover: true,
    });
    const rigNew = installControlledAdapter(agentNew);
    cleanups.push(() => agentNew.stop());
    await agentNew.start();

    // Old node automatically entered drain handover via Hub's non-blocking RPC
    await waitFor(() => agentOld.isDrainingForHandover());
    expect(hub.getNodeHandoverStatus(nodeId)).toEqual({
      nodeId,
      primaryConnected: true,
      drainingConnections: 1,
      drainingActiveRunCount: 1,
      primaryActiveRunCount: 0,
    });

    // Scoped routing: session.steer reaches draining agentOld (NOT primary agentNew!)
    const steerRes = await hub.callNodeRpc<{ delivered: boolean; mode: string }>(
      nodeId,
      "session.steer",
      {
        sessionId: sessA.id,
        runId: handleA.runId,
        generation: 1,
        text: "Focus on unit tests",
      },
      { priority: "control" },
    );
    expect(steerRes).toEqual({ delivered: true, mode: "native_steer" });
    expect(rigOld.steers).toEqual([{ runId: handleA.runId, text: "Focus on unit tests" }]);
    expect(rigNew.steers).toHaveLength(0);

    // Scoped routing: session.cancel reaches draining agentOld and aborts Turn A cleanly
    const cancelRes = await hub.callNodeRpc<{ cancelled: number }>(
      nodeId,
      "session.cancel",
      {
        sessionId: sessA.id,
        runId: handleA.runId,
        newGeneration: 2,
        reason: "user_cancel",
      },
      { priority: "control" },
    );
    expect(cancelRes.cancelled).toBe(1);
    await waitFor(() => oldDrainDone);

    // Backward compatibility: non-handover reconnect still supersedes primary with close code 4000
    const agentNewWs = (agentNew as unknown as { ws: WebSocket | null }).ws!;
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      agentNewWs.once("close", (code, reasonBuf) =>
        resolve({ code, reason: reasonBuf.toString("utf-8") }),
      );
    });
    const agentThird = new NodeAgent({
      nodeId,
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 60_000,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      handoverTakeover: false,
    });
    cleanups.push(() => agentThird.stop());
    await agentThird.start();

    const closed = await closePromise;
    expect(closed.code).toBe(4000);
    expect(closed.reason).toContain("Superseded");
    // Stop agentNew so it doesn't try to reconnect during teardown
    await agentNew.stop();
  });

  it("allows draining generation to reconnect with handoverRole='draining' across Hub restart without displacing primary or retiring primary's runs", async () => {
    const workRoot = makeTempDir("nous-handover-restart");
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    const apiToken = "nous_handover_test_token_3";
    const nodeId = "node-handover-3";

    const createHub = (port: number) =>
      new HubServer({
        port,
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

    let activeHub: HubServer | null = createHub(0);
    const info1 = await activeHub.start();
    const hubPort = info1.port;
    cleanups.push(async () => {
      if (activeHub) {
        await activeHub.stop();
        activeHub = null;
      }
    });

    let oldDrainDone = false;
    const agentOld = new NodeAgent({
      nodeId,
      hubWsUrl: info1.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      onHandoverDrainComplete: () => {
        oldDrainDone = true;
      },
    });
    const rigOld = installControlledAdapter(agentOld);
    cleanups.push(() => agentOld.stop());
    await agentOld.start();

    const bot = activeHub.orchestrator.createBot({
      name: "RestartHandoverBot",
      defaultNodeId: nodeId,
      defaultProvider: "controlled-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
    });

    // Turn A on old gen
    const sessA = activeHub.orchestrator.createSession({ botId: bot.id, title: "Old Turn A" });
    activeHub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-restart-a-1",
      sessionId: sessA.id,
      userPrompt: "Old gen turn across Hub restart",
      cwd: workRoot,
    });
    const handleA = await waitFor(() => rigOld.handles[0]);

    // Takeover with new primary
    const agentNew = new NodeAgent({
      nodeId,
      hubWsUrl: info1.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 250,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      handoverTakeover: true,
    });
    const rigNew = installControlledAdapter(agentNew);
    cleanups.push(() => agentNew.stop());
    await agentNew.start();
    await waitFor(() => agentOld.isDrainingForHandover());

    // Turn B on new primary
    const sessB = activeHub.orchestrator.createSession({ botId: bot.id, title: "New Turn B" });
    activeHub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-restart-b-1",
      sessionId: sessB.id,
      userPrompt: "New gen turn across Hub restart",
      cwd: workRoot,
    });
    const handleB = await waitFor(() => rigNew.handles[0]);

    // Simulate brief Hub restart while BOTH turns are in-flight
    await activeHub.stop();
    activeHub = createHub(hubPort);
    await activeHub.start();

    // Wait for BOTH primary and draining connections to reconnect cleanly
    await waitFor(() => {
      const st = activeHub!.getNodeHandoverStatus(nodeId);
      return st.primaryConnected && st.drainingConnections === 1 ? st : null;
    });

    // Neither Turn A nor Turn B was retired to interrupted_unknown!
    expect(activeHub.orchestrator.getSession(sessA.id)?.status).toBe("running");
    expect(activeHub.orchestrator.getSession(sessB.id)?.status).toBe("running");

    // Finish Turn A on draining old gen and Turn B on primary new gen
    handleA.emit({ type: "done", finalText: "Old gen survived Hub restart" });
    handleA.finish("Old gen survived Hub restart");
    handleB.emit({ type: "done", finalText: "New gen survived Hub restart" });
    handleB.finish("New gen survived Hub restart");

    await waitFor(
      () =>
        activeHub!.orchestrator.getSession(sessA.id)?.status === "idle" &&
        activeHub!.orchestrator.getSession(sessB.id)?.status === "idle",
    );
    await waitFor(() => oldDrainDone);
    const finalStatus = await waitFor(() => {
      const st = activeHub!.getNodeHandoverStatus(nodeId);
      return st.drainingConnections === 0 ? st : null;
    });

    expect(finalStatus).toEqual({
      nodeId,
      primaryConnected: true,
      drainingConnections: 0,
      drainingActiveRunCount: 0,
      primaryActiveRunCount: 0,
    });
  });

  it("retries turns rejected with NODE_DRAINING_FOR_HANDOVER onto the new primary and ignores heartbeat/capability overwrites from draining gen", async () => {
    const workRoot = makeTempDir("nous-handover-retry-guard");
    const keyDir = join(workRoot, "keys");
    const dbPath = join(workRoot, "hub.sqlite");
    const apiToken = "nous_handover_test_token_4";
    const nodeId = "node-handover-4";

    const hub = new HubServer({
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
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    let oldDrainDone = false;
    const agentOld = new NodeAgent({
      nodeId,
      name: "Guard Node",
      agentVersion: "0.9.0-old",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      onHandoverDrainComplete: () => {
        oldDrainDone = true;
      },
    });
    const rigOld = installControlledAdapter(agentOld);
    cleanups.push(() => agentOld.stop());
    await agentOld.start();

    const bot = hub.orchestrator.createBot({
      name: "RetryGuardBot",
      defaultNodeId: nodeId,
      defaultProvider: "controlled-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
    });

    // Hold Turn A on old gen so it stays alive in draining mode
    const sessA = hub.orchestrator.createSession({ botId: bot.id, title: "Hold Old" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-guard-a",
      sessionId: sessA.id,
      userPrompt: "Hold old gen",
      cwd: workRoot,
    });
    const handleA = await waitFor(() => rigOld.handles[0]);

    // Drain old gen BEFORE new primary connects
    const drainRes = await hub.initiateHandoverDrain(nodeId, { reason: "pre_takeover_drain" });
    expect(drainRes.activeRunCount).toBe(1);

    // Submit Turn B while ONLY draining old gen is connected -> rejected with NODE_DRAINING_FOR_HANDOVER and retried in outbox
    const sessB = hub.orchestrator.createSession({ botId: bot.id, title: "Queued For New Primary" });
    hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-guard-b",
      sessionId: sessB.id,
      userPrompt: "Must execute on new primary after retry",
      cwd: workRoot,
    });

    // Give outbox a moment to hit NODE_DRAINING_FOR_HANDOVER on old gen
    await new Promise((r) => setTimeout(r, 120));
    expect(rigOld.handles).toHaveLength(1); // Old gen NEVER accepted Turn B

    // Start new primary with handoverTakeover: true -> queued Turn B immediately dispatches to agentNew!
    const agentNew = new NodeAgent({
      nodeId,
      name: "Guard Node",
      agentVersion: "0.9.9-new",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir,
      allowedRoots: [workRoot],
      heartbeatIntervalMs: 60_000,
      pingIntervalMs: 0,
      reconnectBaseDelayMs: 50,
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      herdrStatusWatcherOptions: { enabled: false },
      handoverTakeover: true,
    });
    const rigNew = installControlledAdapter(agentNew);
    cleanups.push(() => agentNew.stop());
    await agentNew.start();

    const handleB = await waitFor(() => rigNew.handles[0]);
    handleB.emit({ type: "done", finalText: "Dispatched to new primary after drain retry" });
    handleB.finish("Dispatched to new primary after drain retry");
    await waitFor(() => (hub.orchestrator.getSession(sessB.id)?.status === "idle" ? true : null));

    // Verify draining old gen heartbeat & capabilities_update NEVER overwrite new primary's metadata
    (agentOld as unknown as { sendHeartbeat: () => void }).sendHeartbeat();
    (agentOld as unknown as { sendJson: (obj: unknown) => void }).sendJson({
      jsonrpc: "2.0",
      priority: "normal",
      method: "node.capabilities_update",
      params: {
        nodeId,
        timestamp: Date.now(),
        capabilities: {
          acpProviders: ["stale-draining-provider"],
          herdrCore: false,
          agentBrowser: false,
          chromiumAvailable: false,
          osSandbox: "none",
          cow: "none",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const nodeAfter = hub.orchestrator.getNode(nodeId)!;
    expect(nodeAfter.agentVersion).toBe("0.9.9-new");
    expect(nodeAfter.capabilities.acpProviders).not.toContain("stale-draining-provider");

    // Finish Turn A -> old gen exits cleanly
    handleA.emit({ type: "done", finalText: "Old gen done" });
    handleA.finish("Old gen done");
    await waitFor(() => oldDrainDone);
  });
});
