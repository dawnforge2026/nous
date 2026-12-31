import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";
import { BrowserStreamProxy, BROWSER_WS_MAX_BUFFERED_BYTES } from "./ws/browser-stream.js";
import { UiSocketHub, UI_WS_MAX_STALLED_BUFFERED_BYTES } from "./ws/ui-socket.js";
import { PtyWsProxy } from "./ws/pty-proxy.js";
import { getAnomalyService } from "./services/anomaly-service.js";
import {
  MAX_PENDING_BLOBS_PER_PEER,
  RelayTunnelService,
} from "./services/relay-tunnel.js";
import { scanFederationOutboundDlp } from "./services/federation.js";

class FakeWs extends EventEmitter {
  public readonly OPEN = 1;
  public readyState = 1;
  public bufferedAmount = 0;
  public sent: string[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;
  public throwOnSend = false;

  send(data: string) {
    if (this.throwOnSend) {
      throw new Error("EPIPE");
    }
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = { code, reason };
    this.emit("close");
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
  ping() {}
}

describe("@nous/hub P0/P1 Reliability, Security, Relay, BrowserStream, Cron, Race & MCP Tests", () => {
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

  async function startHub(opts?: { approvalTimeoutMs?: number }) {
    const dir = makeDir("nous-hub-p0p1");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      apiToken: "test-admin-token-p0p1",
      outboxPollMs: 60_000,
    });
    if (opts?.approvalTimeoutMs !== undefined) {
      (hub.tools as unknown as { approvalTimeoutMs: number }).approvalTimeoutMs =
        opts.approvalTimeoutMs;
    }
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
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "alpha-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: dir,
    });
    const headers = {
      authorization: "Bearer test-admin-token-p0p1",
      "content-type": "application/json",
    };
    return { dir, hub, bot, baseUrl: `http://127.0.0.1:${hub.port}`, headers };
  }

  it("P0 #5: Hub MCP L2 approval binds real active runId (no false stalled) and persists timeout rejection cleanly", async () => {
    const { dir, hub, bot } = await startHub({ approvalTimeoutMs: 60 });
    hub.tools.registerTool(
      {
        name: "test_l2_action",
        description: "Test L2 action",
        level: "L2",
        group: "core",
        inputSchema: { type: "object", properties: {} },
      },
      async () => ({ executed: true }),
    );
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "MCP L2 Timeout" });
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req-l2-timeout",
      sessionId: sess.id,
      userPrompt: "Do L2 tool",
      cwd: dir,
    });
    hub.orchestrator.claimPendingOutbox("turn", 10);

    // Invoke L2 tool (will block waiting for approval, then time out after 60ms)
    const invokePromise = hub.tools.invokeTool(sess.id, "test_l2_action", {});
    await new Promise((r) => setTimeout(r, 15));

    // While waiting: job state MUST be waiting_approval with the REAL runId!
    expect(hub.orchestrator.getJob(turn.jobId)?.state).toBe("waiting_approval");
    const pending = hub.orchestrator.listPendingApprovals();
    expect(pending).toHaveLength(1);
    const apprRow = hub.coreDb.db
      .prepare("SELECT run_id FROM approval_requests WHERE approval_id = ?")
      .get(pending[0]!.approvalId) as { run_id: string };
    expect(apprRow.run_id).toBe(turn.runId);

    // Wait for 60ms timeout -> approval_requests must be resolved and session must NOT be stuck in awaiting_approval!
    const res = await invokePromise;
    expect(res.ok).toBe(false);
    expect(hub.orchestrator.listPendingApprovals()).toHaveLength(0);
    expect(hub.orchestrator.getSession(sess.id)?.status).toBe("running");
    expect(hub.orchestrator.getJob(turn.jobId)?.state).toBe("running");
  });

  it("P0 #5: BrowserStreamProxy closes stalled viewer (>2 MiB) with 1008 backpressure_timeout and NEVER fabricates synthetic ack", () => {
    const sentNotifications: Array<{ method: string; params: unknown }> = [];
    const fakeNodeBridge = {
      isNodeConnected: () => true,
      sendNodeNotification: (_nodeId: string, method: string, params: unknown) => {
        sentNotifications.push({ method, params });
        return true;
      },
    } as never;

    const proxy = new BrowserStreamProxy({
      orchestrator: {} as never,
      nodeBridge: fakeNodeBridge,
      pausedLeases: new Map(),
      locks: {
        getActiveInteractiveProfileLock: () => undefined,
        acquireInteractiveProfileLock: () => ({}) as never,
        releaseInteractiveProfileLockByViewer: () => {},
        clearInteractiveProfileLocksForNode: () => {},
        isInteractiveLockedByOther: () => false,
        countFrozenSiblingBots: () => 0,
      },
    });

    const stalledWs = new FakeWs();
    stalledWs.bufferedAmount = BROWSER_WS_MAX_BUFFERED_BYTES + 1024;
    const viewersMap = (proxy as unknown as { browserViewers: Map<string, unknown> }).browserViewers;
    const byProfileMap = (proxy as unknown as { browserViewersByProfile: Map<string, Set<string>> })
      .browserViewersByProfile;
    viewersMap.set("v1", {
      viewerId: "v1",
      nodeId: "node-1",
      profileId: "prof-1",
      ws: stalledWs,
      mode: "spectate",
    });
    byProfileMap.set("node-1::prof-1", new Set(["v1"]));

    proxy.deliverToBrowserViewers(
      "node-1",
      "prof-1",
      "v1",
      { type: "frame", seq: 1, data: "base64..." },
      { isFrame: true },
    );

    expect(stalledWs.closedWith).toEqual({ code: 1008, reason: "backpressure_timeout" });
    expect(stalledWs.sent).toHaveLength(0);
    // Strictly ZERO synthetic acks sent to NodeAgent!
    expect(sentNotifications.some((n) => n.method.includes("ack"))).toBe(false);
  });

  it("P0 #2 & #4: Federation DLP catches nous_hk/nous_dev/extcb/camelCase secrets; RelayTunnelService caps pending blobs per peer", async () => {
    const { hub } = await startHub();
    const ctx = (hub as unknown as { ctx: import("./context.js").HubContext }).ctx;

    const peerEntry = {
      config: {
        id: "peer-1",
        label: "Peer",
        hubUrl: "http://127.0.0.1:1",
        dlp: { enabled: true },
      },
      customDlpRules: [],
    } as never;
    expect(() =>
      scanFederationOutboundDlp(peerEntry, {
        title: "DLP check",
        prompt: "leaked nous_hk_0123456789abcdef0123456789abcdef",
      }),
    ).toThrow(/builtin:nous_api_token/);
    expect(() =>
      scanFederationOutboundDlp(peerEntry, {
        title: "DLP check",
        prompt: 'callbackToken: "secret_cb_token_12345"',
      }),
    ).toThrow(/builtin:camelcase_secret_assignment/);

    // RelayTunnelService per-peer pending blob cap (MAX_PENDING_BLOBS_PER_PEER = 4)
    const sentToPeer: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const fakeCloudPort = {
      isEnabled: () => true,
      getBufferedAmount: () => 0,
      sendToPeer: async (_peerId: string, env: { type: string; payload?: Record<string, unknown> }) => {
        sentToPeer.push(env);
        return true;
      },
      onPeerMessage: () => () => {},
      onPeerTunnelReset: () => () => {},
    };
    const tunnelCtx = { ...ctx, cloudPort: fakeCloudPort, maxArtifactUploadBytes: 10 * 1024 * 1024 };
    const tunnel = new RelayTunnelService(
      tunnelCtx as unknown as import("./context.js").HubContext,
      () => hub.app,
      "secret",
    );
    const handleBlobInit = (
      tunnel as unknown as {
        handleBlobInit: (id: { peerId: string }, env: unknown) => Promise<void>;
      }
    ).handleBlobInit.bind(tunnel);

    for (let i = 0; i < MAX_PENDING_BLOBS_PER_PEER; i++) {
      await handleBlobInit(
        { peerId: "peer-1" },
        {
          type: "blob_init",
          id: `up_${i}`,
          payload: {
            uploadId: `up_${i}`,
            mimeType: "image/png",
            totalBytes: 1024,
            sha256: "a".repeat(64),
          },
          timestamp: Date.now(),
        },
      );
    }
    expect(sentToPeer.filter((m) => m.type === "blob_ack")).toHaveLength(MAX_PENDING_BLOBS_PER_PEER);

    // 5th concurrent pending blob from same peer MUST be rejected with TOO_MANY_PENDING_UPLOADS
    await handleBlobInit(
      { peerId: "peer-1" },
      {
        type: "blob_init",
        id: "up_overflow",
        payload: {
          uploadId: "up_overflow",
          mimeType: "image/png",
          totalBytes: 1024,
          sha256: "a".repeat(64),
        },
        timestamp: Date.now(),
      },
    );
    const lastMsg = sentToPeer[sentToPeer.length - 1]!;
    expect(lastMsg.type).toBe("blob_error");
    expect(lastMsg.payload?.error).toBe("TOO_MANY_PENDING_UPLOADS");
  });

  it("P0 #6 & #7 & P1 #8: AnomalyService alerts distinct critical anomalies, Cron returns 409 on double-run & skips deleted session, forward hasMore works, Workstream Race callback fires, WS backpressure/PTY guards & MCP schema hardening work", async () => {
    const { dir, hub, bot, baseUrl, headers } = await startHub();
    const ctx = (hub as unknown as { ctx: import("./context.js").HubContext }).ctx;

    // 1. AnomalyService does NOT suppress 2 distinct critical anomalies of the same kind in one session
    const sAnom = hub.orchestrator.createSession({ botId: bot.id, title: "Dual Critical" });
    const now = Date.now();
    hub.coreDb.db
      .prepare(
        `INSERT INTO agent_anomalies (id, kind, severity, status, session_id, bot_id, fingerprint, title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at)
         VALUES
           ('anom_c1', 'LONG_TOOL_RUN', 'critical', 'open', ?, ?, 'long_tool_run:c1', 'Slow 1', 'Slow tool 1', '{}', 1, ?, ?),
           ('anom_c2', 'LONG_TOOL_RUN', 'critical', 'open', ?, ?, 'long_tool_run:c2', 'Slow 2', 'Slow tool 2', '{}', 1, ?, ?)`,
      )
      .run(sAnom.id, bot.id, now, now, sAnom.id, bot.id, now, now);
    const emittedAnomalies: string[] = [];
    const unsub = hub.eventBus.onDurable((ev) => {
      if (ev.kind === "anomaly_detected") {
        emittedAnomalies.push(String((ev.payload as { anomalyId?: string }).anomalyId));
      }
    });
    const anomSvc = getAnomalyService(ctx);
    const a1 = anomSvc.enrichAnomaly(hub.orchestrator.getAgentAnomaly("anom_c1")!);
    const a2 = anomSvc.enrichAnomaly(hub.orchestrator.getAgentAnomaly("anom_c2")!);
    (
      anomSvc as unknown as {
        notifyCriticalAnomalies: (cands: unknown[], resolved: unknown[]) => void;
      }
    ).notifyCriticalAnomalies([a1, a2], []);
    unsub();
    expect(emittedAnomalies.sort()).toEqual(["anom_c1", "anom_c2"]);

    // 2. POST /api/v1/cron/:id/run returns 409 on duplicate/already-fired one-shot wakeup
    const onceJob = hub.orchestrator.createCronJob({
      name: "One-shot guard",
      scheduleMode: "once",
      runAt: Date.now() + 60_000,
      autoDelete: false,
      kind: "turn",
      prompt: "Ping",
      botId: bot.id,
      sessionId: sAnom.id,
    });
    const run1 = await fetch(`${baseUrl}/api/v1/cron/${onceJob.id}/run`, {
      method: "POST",
      headers,
    });
    expect(run1.status).toBe(200);
    const run2 = await fetch(`${baseUrl}/api/v1/cron/${onceJob.id}/run`, {
      method: "POST",
      headers,
    });
    expect(run2.status).toBe(409);

    // 3. One-shot wakeup targeting a deleted session does NOT spawn an orphan session on listBots()[0]
    const sTemp = hub.orchestrator.createSession({ botId: bot.id, title: "Soon deleted" });
    const orphanWakeup = hub.orchestrator.createCronJob({
      name: "Deleted target wakeup",
      scheduleMode: "once",
      runAt: Date.now() + 60_000,
      kind: "turn",
      prompt: "Should not create orphan session",
      sessionId: sTemp.id,
    });
    hub.orchestrator.deleteSession(sTemp.id);
    const countBefore = hub.orchestrator.listSessions().length;
    await ctx.services.outboxAndEvents.executeCronJob(orphanWakeup, new Date());
    expect(hub.orchestrator.listSessions().length).toBe(countBefore);

    // 4. Forward pagination hasMore on GET /api/v1/sessions/:id/events?limit=2 and ?afterSeq=0&limit=2
    const sPag = hub.orchestrator.createSession({ botId: bot.id, title: "Forward pagination" });
    for (let i = 1; i <= 3; i++) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `fwd-pag-${i}`,
        sessionId: sPag.id,
        userPrompt: `Msg ${i}`,
        cwd: dir,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sPag.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "done", finalText: `Ans ${i}` },
      });
    }
    const fwd1 = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${sPag.id}/events?limit=2`, { headers })
    ).json()) as { events: Array<{ seq: number }>; hasMore: boolean };
    expect(fwd1.events).toHaveLength(2);
    expect(fwd1.hasMore).toBe(true);

    const fwd2 = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${sPag.id}/events?afterSeq=0&limit=2`, { headers })
    ).json()) as { events: Array<{ seq: number }>; hasMore: boolean };
    expect(fwd2.events).toHaveLength(2);
    expect(fwd2.hasMore).toBe(true);

    // 5. Workstream-bound Session Race invokes handleSessionEventForRace on assistant_final (no early return)
    const ws = hub.orchestrator.createWorkstream({ title: "Race WS", briefMd: "Race work" });
    const sRaceLane = hub.orchestrator.createSession({
      botId: bot.id,
      workstreamId: ws.id,
      title: "WS Race Lane",
    });
    const raceCalls: Array<{ sessionId: string; kind: string }> = [];
    const origHandler = ctx.services.race.handleSessionEventForRace.bind(ctx.services.race);
    ctx.services.race.handleSessionEventForRace = (sessionId: string, kind: string) => {
      raceCalls.push({ sessionId, kind });
      return origHandler(sessionId, kind);
    };
    const rTurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "ws-race-turn",
      sessionId: sRaceLane.id,
      userPrompt: "Race prompt",
      cwd: dir,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sRaceLane.id,
      runId: rTurn.runId,
      generation: rTurn.generation,
      event: { type: "done", finalText: "Race lane finished" },
    });
    expect(raceCalls.some((c) => c.sessionId === sRaceLane.id && c.kind === "assistant_final")).toBe(
      true,
    );

    // 6. /ws/ui closes >16 MiB stalled client and isolates throwing ws.send
    const uiHub = new UiSocketHub(0);
    const stalledUi = new FakeWs();
    const throwingUi = new FakeWs();
    const healthyUi = new FakeWs();
    uiHub.handleUiSocket(stalledUi as unknown as WebSocket, []);
    uiHub.handleUiSocket(throwingUi as unknown as WebSocket, []);
    uiHub.handleUiSocket(healthyUi as unknown as WebSocket, []);
    stalledUi.bufferedAmount = UI_WS_MAX_STALLED_BUFFERED_BYTES + 1;
    throwingUi.throwOnSend = true;
    uiHub.broadcastUi({ scope: "durable", event: { kind: "test" } });
    expect(stalledUi.closedWith).toEqual({ code: 1008, reason: "backpressure_timeout" });
    expect(uiHub.clients.has(stalledUi as unknown as WebSocket)).toBe(false);
    expect(uiHub.clients.has(throwingUi as unknown as WebSocket)).toBe(false);
    expect(healthyUi.sent.length).toBeGreaterThanOrEqual(2);

    // 7. /ws/pty clientClosed race guard + closeForNode teardown
    const ptyNotifications: Array<{ method: string; params: unknown }> = [];
    let resolveAttach!: (val: unknown) => void;
    const ptyProxy = new PtyWsProxy({
      isNodeConnected: () => true,
      callNodeRpc: () =>
        new Promise((res) => {
          resolveAttach = res;
        }),
      sendNodeNotification: (_nodeId: string, method: string, params: unknown) => {
        ptyNotifications.push({ method, params });
        return true;
      },
    } as never);
    const earlyCloseWs = new FakeWs();
    const attachPromise = ptyProxy.handlePtyProxySocket(
      earlyCloseWs as unknown as WebSocket,
      "node-1",
      "term-race",
      {},
    );
    earlyCloseWs.close();
    resolveAttach({ name: "term-race", backend: "builtin", status: "running" });
    await attachPromise;
    expect(earlyCloseWs.sent).toHaveLength(0);
    expect(ptyNotifications.filter((n) => n.method === "pty.detach").length).toBeGreaterThanOrEqual(1);

    const nodeDcWs = new FakeWs();
    (
      ptyProxy as unknown as { ptyClients: Map<string, Set<WebSocket>> }
    ).ptyClients.set("node-dc::shell", new Set([nodeDcWs as unknown as WebSocket]));
    expect(ptyProxy.closeForNode("node-dc", "node_disconnected")).toBe(1);
    expect(nodeDcWs.closedWith).toEqual({ code: 1011, reason: "node_disconnected" });

    // 8. MCP hardening: nous_worktree_list is L1 (hidden on non-owner-locked L0 sessions, blocked on call for all L0),
    //    nous_bot_delegate_batch exposes worktreeId, nous_knowledge_propose_draft rejects invalid kind and secrets in title
    const l0Sess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "L0 Session",
      ownerLockedReadonly: true,
    });
    hub.orchestrator.submitTurn({
      callerId: "channel:guest",
      requestId: "l0-mcp-check",
      sessionId: l0Sess.id,
      userPrompt: "hi",
      cwd: dir,
      permissionLevel: "L0",
    });
    const l0Tools = hub.tools.listToolsForSession(l0Sess.id).map((t) => t.name);
    expect(l0Tools).not.toContain("nous_worktree_list");

    const batchSpec = hub.tools.listTools().find((t) => t.name === "nous_bot_delegate_batch");
    const taskProps = (
      batchSpec?.inputSchema as {
        properties: { tasks: { items: { properties: Record<string, unknown> } } };
      }
    ).properties.tasks.items.properties;
    expect(taskProps.worktreeId).toBeDefined();

    const ownerSess = hub.orchestrator.createSession({ botId: bot.id, title: "Owner MCP" });
    const badKindRes = await hub.tools.invokeTool(ownerSess.id, "nous_knowledge_propose_draft", {
      kind: "invalid_kind",
      title: "Clean title",
      contentMd: "Clean content",
    });
    expect(badKindRes.ok).toBe(false);
    expect(badKindRes.error).toContain("INVALID_DRAFT_KIND");

    const secretTitleRes = await hub.tools.invokeTool(ownerSess.id, "nous_knowledge_propose_draft", {
      kind: "skill",
      title: "Leaked extcb_0123456789abcdef0123456789abcdef",
      contentMd: "Clean content",
    });
    expect(secretTitleRes.ok).toBe(false);
    expect(secretTitleRes.error).toMatch(/secret/i);

    // 9. MemoryConsolidator suppresses re-promotion for 'applied' drafts & excludes 'rejected' drafts from GC
    const appliedDraft = hub.orchestrator.createSkillDraft({
      kind: "skill",
      sourceSession: ownerSess.id,
      title: "preference-my-pref",
      contentMd: "Source: global/preference/my-pref",
      sourceKind: "memory_promote",
    });
    hub.orchestrator.updateSkillDraftStatus(appliedDraft.id, "applied");
    const rejectedDraft = hub.orchestrator.createSkillDraft({
      kind: "skill",
      sourceSession: ownerSess.id,
      title: "pitfall-rejected-one",
      contentMd: "Source: global/pitfall/rejected-one",
      sourceKind: "memory_promote",
    });
    hub.orchestrator.updateSkillDraftStatus(rejectedDraft.id, "rejected");

    const consolidator = ctx.services.memoryConsolidator as unknown as {
      hasDuplicatePromoteDraft: (
        card: Record<string, unknown>,
        kind: "skill" | "invariant",
        title: string,
        contentMd: string,
        drafts: unknown[],
        sessionId: string,
      ) => boolean;
      isCardAlreadyPromoted: (
        card: Record<string, unknown>,
        publicScopeId: string | null,
        drafts: unknown[],
      ) => boolean;
    };
    const allDrafts = hub.orchestrator.listSkillDrafts();
    expect(
      consolidator.hasDuplicatePromoteDraft(
        { scope: "global", scopeId: null, category: "preference", key: "my-pref", summary: "s", content: "c" },
        "skill",
        "preference-my-pref",
        "Source: global/preference/my-pref",
        allDrafts,
        ownerSess.id,
      ),
    ).toBe(true);
    expect(
      consolidator.isCardAlreadyPromoted(
        { scope: "global", scopeId: null, category: "pitfall", key: "rejected-one" },
        null,
        allDrafts,
      ),
    ).toBe(true);
  });
});
