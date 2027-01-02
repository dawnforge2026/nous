import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMigrationV49, SCHEMA_VERSION } from "@nous/core-engine";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM: "darwin" | "win32" | "linux" =
  process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";

async function callMcpTool(
  baseUrl: string,
  hub: HubServer,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data: unknown }> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${sessionId}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return {
    isError: Boolean(body.result?.isError),
    text,
    data,
  };
}

describe("Wave 1A: Hub MCP ACL & Decision GrantBundle real approval_grants minting", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function bootHub(prefix: string): Promise<{ dir: string; hub: HubServer; baseUrl: string }> {
    const dir = makeDir(prefix);
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_wave1a_test_token",
      outboxPollMs: 60_000,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    hub.orchestrator.upsertNode({
      id: "node-w1a",
      name: "Wave1A Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-w1a",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    return { dir, hub, baseUrl: info.baseUrl };
  }

  it("1. allows same-bot L1+ read-only nous_session_status across sibling sessions with safe compact snapshot, while blocking cross-bot, L0, and sibling nous_session_send", async () => {
    const { dir, hub, baseUrl } = await bootHub("nous-w1a-sibling-status");

    const botA = hub.orchestrator.createBot({
      name: "alpha-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const botB = hub.orchestrator.createBot({
      name: "beta-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const callerSess = hub.orchestrator.createSession({ botId: botA.id, title: "Caller Thread" });
    const childSess = hub.orchestrator.createSession({
      botId: botA.id,
      parentSessionId: callerSess.id,
      title: "Child Worker",
    });
    const siblingSess = hub.orchestrator.createSession({
      botId: botA.id,
      title: "Sibling Release Build",
    });
    const guestL0Sess = hub.orchestrator.createSession({
      botId: botA.id,
      title: "Guest L0 Thread",
    });
    const otherBotSess = hub.orchestrator.createSession({
      botId: botB.id,
      title: "Beta Confidential Task",
    });

    // Put guestL0Sess into an L0 read-only turn
    hub.orchestrator.submitTurn({
      callerId: "channel:guest",
      requestId: "w1a-guest-l0",
      sessionId: guestL0Sess.id,
      cwd: dir,
      userPrompt: "Guest read-only prompt",
      permissionLevel: "L0",
    });

    // Turn 1 on siblingSess completes with a raw transcript containing a sensitive marker
    const t1 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "w1a-sib-t1",
      sessionId: siblingSess.id,
      cwd: dir,
      userPrompt: "SECRET_USER_PROMPT_DO_NOT_LEAK",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: siblingSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText: "RAW_TRANSCRIPT_DO_NOT_LEAK sk-live-secret1234567890abcdef",
        stopReason: "end_turn",
      },
    });

    // Turn 2 on siblingSess is actively running with a plan_update, an in-flight tool_start, and a pending one-shot wakeup
    const t2 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "w1a-sib-t2",
      sessionId: siblingSess.id,
      cwd: dir,
      userPrompt: "Run deployment verification",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: siblingSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "plan_update",
        entries: [
          { content: "Build package", status: "completed", priority: "high" },
          { content: "Run integration tests", status: "in_progress", priority: "high" },
          { content: "Publish report", status: "pending", priority: "medium" },
        ],
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: siblingSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "tool_start",
        callId: "call_build_1",
        name: "run_command",
        input: { command: "echo SECRET_TOOL_INPUT_TOKEN" },
      },
    });
    hub.orchestrator.createCronJob({
      botId: botA.id,
      name: "Check CI",
      scheduleMode: "once",
      runAt: Date.now() + 120_000,
      sessionId: siblingSess.id,
      prompt: "Recheck CI",
      autoDelete: true,
    });

    // Seed a summary on childSess (same subtree)
    const tc = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "w1a-child-t1",
      sessionId: childSess.id,
      cwd: dir,
      userPrompt: "Child task",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSess.id,
      runId: tc.runId,
      generation: tc.generation,
      event: {
        type: "done",
        finalText: "CHILD_SUBTREE_SUMMARY_OK",
        stopReason: "end_turn",
      },
    });

    // (a) Same-bot sibling nous_session_status succeeds with compact safe progress snapshot
    const sibRes = await callMcpTool(baseUrl, hub, callerSess.id, "nous_session_status", {
      sessionId: siblingSess.id,
    });
    expect(sibRes.isError).toBe(false);
    expect(sibRes.text).not.toContain("RAW_TRANSCRIPT_DO_NOT_LEAK");
    expect(sibRes.text).not.toContain("SECRET_USER_PROMPT_DO_NOT_LEAK");
    expect(sibRes.text).not.toContain("SECRET_TOOL_INPUT_TOKEN");
    expect(sibRes.text).not.toContain("sk-live-secret");

    const sibPayload = sibRes.data as {
      found: boolean;
      session: Record<string, unknown>;
    };
    expect(sibPayload.found).toBe(true);
    expect(sibPayload.session).toMatchObject({
      scope: "same_bot_sibling",
      sessionId: siblingSess.id,
      title: "Sibling Release Build",
      botId: botA.id,
      status: "running",
      turnCount: 2,
      stepCount: 1,
      activeToolName: "run_command",
      rolledOverTo: null,
      hasPendingAsyncContinuation: true,
    });
    expect(typeof sibPayload.session.updatedAt).toBe("number");
    expect(String(sibPayload.session.progressSummary)).toContain("run_command");
    expect(sibPayload.session.lastSummary).toBeUndefined();
    expect(sibPayload.session.worktreePath).toBeUndefined();

    // After tool_end completes, activeToolName clears and progressSummary reflects plan progress
    hub.orchestrator.ingestTurnEvent({
      sessionId: siblingSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "tool_end",
        callId: "call_build_1",
        output: "SECRET_TOOL_OUTPUT_VALUE",
        isError: false,
        durationMs: 42,
      },
    });
    const sibAfterTool = await callMcpTool(baseUrl, hub, callerSess.id, "nous_session_status", {
      sessionId: siblingSess.id,
    });
    expect(sibAfterTool.isError).toBe(false);
    expect(sibAfterTool.text).not.toContain("SECRET_TOOL_OUTPUT_VALUE");
    const sibAfterSession = (sibAfterTool.data as { session: Record<string, unknown> }).session;
    expect(sibAfterSession.activeToolName).toBeNull();
    expect(String(sibAfterSession.progressSummary)).toContain("Plan 1/3 completed");

    // (b) Same subtree target retains richer fields (lastSummary, parentSessionId, rootSessionId)
    const childRes = await callMcpTool(baseUrl, hub, callerSess.id, "nous_session_status", {
      sessionId: childSess.id,
    });
    expect(childRes.isError).toBe(false);
    const childSession = (childRes.data as { session: Record<string, unknown> }).session;
    expect(childSession.scope).toBeUndefined();
    expect(childSession.parentSessionId).toBe(callerSess.id);
    expect(childSession.rootSessionId).toBe(callerSess.rootSessionId);
    expect(childSession.lastSummary).toBe("CHILD_SUBTREE_SUMMARY_OK");

    // (c) Cross-bot nous_session_status remains strictly rejected
    const crossBotRes = await callMcpTool(baseUrl, hub, callerSess.id, "nous_session_status", {
      sessionId: otherBotSess.id,
    });
    expect(crossBotRes.isError).toBe(true);
    expect(crossBotRes.text).toContain("FORBIDDEN_SESSION_SCOPE");

    // (d) Same-bot L0 guest caller remains strictly rejected from inspecting sibling sessions
    const l0SiblingRes = await callMcpTool(baseUrl, hub, guestL0Sess.id, "nous_session_status", {
      sessionId: siblingSess.id,
    });
    expect(l0SiblingRes.isError).toBe(true);
    expect(l0SiblingRes.text).toContain("FORBIDDEN_SESSION_SCOPE");

    // (e) Write/control operation nous_session_send across same-bot sibling remains strictly rejected
    const siblingSendRes = await callMcpTool(baseUrl, hub, callerSess.id, "nous_session_send", {
      sessionId: siblingSess.id,
      text: "Try to steer sibling session",
    });
    expect(siblingSendRes.isError).toBe(true);
    expect(siblingSendRes.text).toContain("FORBIDDEN_SESSION_SCOPE");
  });

  it("2. grants nous_workstream_create creator session initial bind/brief/doc authorization with different coordinatorBotId while blocking unrelated sessions", async () => {
    const { dir, hub, baseUrl } = await bootHub("nous-w1a-ws-creator");

    // Verify migration v49 is active and idempotent
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(49);
    expect(() => applyMigrationV49(hub.coreDb.db)).not.toThrow();

    const creatorBot = hub.orchestrator.createBot({
      name: "creator-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const coordBot = hub.orchestrator.createBot({
      name: "coord-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const outsiderBot = hub.orchestrator.createBot({
      name: "outsider-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const creatorSess = hub.orchestrator.createSession({ botId: creatorBot.id, title: "Creator Session" });
    const creatorOtherLaneSess = hub.orchestrator.createSession({
      botId: creatorBot.id,
      title: "Unrelated CreatorBot Lane",
    });
    const coordSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Coordinator Session" });
    const outsiderSess = hub.orchestrator.createSession({ botId: outsiderBot.id, title: "Outsider Session" });

    // (a) Creator creates workstream assigning coordBot as coordinatorBotId with bindCurrentSession: false
    const createRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_create", {
      title: "Cross-Bot Launch",
      coordinatorBotId: coordBot.id,
      bindCurrentSession: false,
    });
    expect(createRes.isError).toBe(false);
    const created = createRes.data as {
      workstream: {
        id: string;
        coordinatorBotId: string | null;
        creatorSessionId?: string | null;
        creatorBotId?: string | null;
      };
      boundSessionIds: string[];
    };
    const wsId = created.workstream.id;
    expect(created.workstream.coordinatorBotId).toBe(coordBot.id);
    expect(created.workstream.creatorSessionId).toBe(creatorSess.id);
    expect(created.workstream.creatorBotId).toBe(creatorBot.id);
    expect(created.boundSessionIds).toEqual([]);

    // Creator (even while unbound & not coordinator!) can initialize brief, write initial doc, and bind itself
    const briefRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_update_brief", {
      workstreamId: wsId,
      briefMd: "# Launch Brief\nInitialized by creator session.",
    });
    expect(briefRes.isError).toBe(false);
    expect(hub.orchestrator.getWorkstream(wsId)?.briefMd).toContain("Initialized by creator session.");

    const docRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_write_doc", {
      workstreamId: wsId,
      slug: "initial-spec",
      title: "Initial Spec",
      contentMd: "Spec authored by creator.",
    });
    expect(docRes.isError).toBe(false);
    expect(hub.orchestrator.getWorkstreamDoc(wsId, "initial-spec")?.authorBotId).toBe(creatorBot.id);

    const bindRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_bind_session", {
      workstreamId: wsId,
    });
    expect(bindRes.isError).toBe(false);
    expect(hub.orchestrator.getSession(creatorSess.id)?.workstreamId).toBe(wsId);

    // Coordinator Bot writes its own doc; creator STILL cannot overwrite coordinator-owned doc
    const coordDocRes = await callMcpTool(baseUrl, hub, coordSess.id, "nous_workstream_write_doc", {
      workstreamId: wsId,
      slug: "coord-plan",
      title: "Coordinator Plan",
      contentMd: "Owned by coordinator.",
    });
    expect(coordDocRes.isError).toBe(false);

    const clobberRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_write_doc", {
      workstreamId: wsId,
      slug: "coord-plan",
      title: "Clobbered",
      contentMd: "Should fail",
    });
    expect(clobberRes.isError).toBe(true);
    expect(clobberRes.text).toContain("DOC_OWNED_BY_ANOTHER_BOT");

    // (b) Unrelated third session (outsiderSess) AND another unrelated lane of creatorBot remain strictly blocked
    for (const unauthorizedSess of [outsiderSess, creatorOtherLaneSess]) {
      const badBind = await callMcpTool(
        baseUrl,
        hub,
        unauthorizedSess.id,
        "nous_workstream_bind_session",
        { workstreamId: wsId },
      );
      expect(badBind.isError).toBe(true);
      expect(badBind.text).toContain("FORBIDDEN_WORKSTREAM_ACCESS");

      const badBrief = await callMcpTool(
        baseUrl,
        hub,
        unauthorizedSess.id,
        "nous_workstream_update_brief",
        { workstreamId: wsId, briefMd: "Hijack attempt" },
      );
      expect(badBrief.isError).toBe(true);
      expect(badBrief.text).toContain("WORKSTREAM_SINGLE_WRITER_VIOLATION");

      const badDoc = await callMcpTool(
        baseUrl,
        hub,
        unauthorizedSess.id,
        "nous_workstream_write_doc",
        {
          workstreamId: wsId,
          slug: "unauthorized-doc",
          title: "Unauthorized",
          contentMd: "Should fail",
        },
      );
      expect(badDoc.isError).toBe(true);
      expect(badDoc.text).toContain("WORKSTREAM_NOT_BOUND");
    }

    // (c) bindCallerSession alias works alongside coordinatorBotId override
    const createAliasRes = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_create", {
      title: "Alias Bind Launch",
      coordinatorBotId: coordBot.id,
      bindCallerSession: true,
    });
    expect(createAliasRes.isError).toBe(false);
    const wsAliasId = (createAliasRes.data as { workstream: { id: string } }).workstream.id;
    expect(hub.orchestrator.getSession(creatorSess.id)?.workstreamId).toBe(wsAliasId);

    const aliasBrief = await callMcpTool(baseUrl, hub, creatorSess.id, "nous_workstream_update_brief", {
      workstreamId: wsAliasId,
      briefMd: "# Alias Brief OK",
    });
    expect(aliasBrief.isError).toBe(false);
  });

  it("3. mints real approval_grants rows in DecisionService.answerDecisionWithGrantBundle, authorizes matching Soft L2 tools, rejects Hard L2/wildcards, and respects skipGrantBundle", async () => {
    const { dir, hub, baseUrl } = await bootHub("nous-w1a-decision-grants");
    const authHeaders = {
      Authorization: "Bearer nous_wave1a_test_token",
      "Content-Type": "application/json",
    };

    const bot = hub.orchestrator.createBot({
      name: "deploy-bot",
      defaultNodeId: "node-w1a",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    // Register a Soft L2 confirm tool with per-environment approvalScopeKey
    let deployRuns = 0;
    hub.tools.registerTool(
      {
        name: "deploy_release",
        description: "Deploy release artifact to a target environment",
        access: "confirm",
        inputSchema: {
          type: "object",
          properties: { env: { type: "string" } },
          required: ["env"],
        },
      },
      async (args) => {
        deployRuns += 1;
        return { deployed: true, env: String(args.env) };
      },
      undefined,
      {
        resolveLevel: (args) => ({
          level: "L2",
          approvalScopeKey: `env:${String(args.env ?? "staging")}`,
        }),
      },
    );

    const approvals: Array<{ approvalId: string; sessionId: string; matchedRule?: string }> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push(evt.payload as (typeof approvals)[number]);
      }
    });
    cleanups.push(unsub);

    const ws = hub.orchestrator.createWorkstream({ title: "Release Train" });
    const sessWs1 = hub.orchestrator.createSession({ botId: bot.id, workstreamId: ws.id, title: "WS Lead" });
    const sessWs2 = hub.orchestrator.createSession({ botId: bot.id, workstreamId: ws.id, title: "WS Peer" });
    const sessUnrelated = hub.orchestrator.createSession({ botId: bot.id, title: "Unrelated Session" });

    // (a) Create multi-select decision with overlapping grantBundle rules (dedup + max TTL)
    const dec1 = hub.orchestrator.createDecisionRequest({
      sessionId: sessWs1.id,
      title: "Approve staging deployment",
      question: "Allow automated staging deploy?",
      multiSelect: true,
      options: [
        {
          id: "opt_fast",
          label: "Approve staging (1h)",
          grantBundle: [
            {
              matchedRule: "hub_tool:deploy_release",
              targetScope: "env:staging",
              ttlMs: 3_600_000,
              label: "Staging deploy",
            },
          ],
        },
        {
          id: "opt_extended",
          label: "Extend staging TTL (4h) + dryrun",
          grantBundle: [
            {
              matchedRule: "hub_tool:deploy_release",
              targetScope: "env:staging",
              ttlMs: 4 * 3_600_000,
            },
            {
              matchedRule: "hub_tool:deploy_dryrun",
              targetScope: "*",
              ttlMs: 2 * 3_600_000,
            },
          ],
        },
      ],
    });

    const answerRes = await fetch(`${baseUrl}/api/v1/decisions/${dec1.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["opt_fast", "opt_extended"],
        answeredBy: "owner-test",
      }),
    });
    expect(answerRes.status).toBe(200);
    const answerJson = (await answerRes.json()) as {
      ok: boolean;
      mintedGrants: Array<{
        id: string;
        scopeKind: string;
        scopeId: string;
        matchedRule: string;
        targetScope: string;
        grantedBy: string;
        createdAt: number;
        expiresAt: number | null;
      }>;
    };
    expect(answerJson.ok).toBe(true);
    expect(answerJson.mintedGrants).toHaveLength(2);

    const stagingGrant = answerJson.mintedGrants.find((g) => g.matchedRule === "hub_tool:deploy_release");
    expect(stagingGrant).toBeDefined();
    expect(stagingGrant?.scopeKind).toBe("tree");
    expect(stagingGrant?.scopeId).toBe(`ws:${ws.id}`);
    expect(stagingGrant?.targetScope).toBe("env:staging");
    expect(stagingGrant?.grantedBy).toBe(`owner:decision:${dec1.id}`);
    // Dedup kept the larger 4h TTL
    expect((stagingGrant!.expiresAt ?? 0) - stagingGrant!.createdAt).toBe(4 * 3_600_000);

    // Verify persisted in SQLite `approval_grants`
    const dbRows = hub.coreDb.db
      .prepare("SELECT * FROM approval_grants WHERE scope_id = ?")
      .all(`ws:${ws.id}`) as Array<{ matched_rule: string; target_scope: string }>;
    expect(dbRows).toHaveLength(2);

    // Matching Soft L2 call on sessWs1 AND peer sessWs2 succeeds with ZERO approval prompt!
    const run1 = await hub.tools.invokeTool(sessWs1.id, "deploy_release", { env: "staging" });
    expect(run1.ok).toBe(true);
    const run2 = await hub.tools.invokeTool(sessWs2.id, "deploy_release", { env: "staging" });
    expect(run2.ok).toBe(true);
    expect(deployRuns).toBe(2);
    expect(approvals).toHaveLength(0);

    // Non-matching targetScope (`env:prod`) STILL prompts for L2 approval!
    const prodCallP = hub.tools.invokeTool(sessWs1.id, "deploy_release", { env: "prod" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(1);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[0]!.approvalId,
      sessionId: sessWs1.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await prodCallP).ok).toBe(false);

    // Unrelated session outside workstream/tree STILL prompts for L2 approval!
    const unrelatedCallP = hub.tools.invokeTool(sessUnrelated.id, "deploy_release", { env: "staging" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(2);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[1]!.approvalId,
      sessionId: sessUnrelated.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await unrelatedCallP).ok).toBe(false);

    // (b) Unbound session scopes grant to rootSessionId (shared with delegated child)
    const rootSess = hub.orchestrator.createSession({ botId: bot.id, title: "Root Unbound" });
    const childSess = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: rootSess.id,
      title: "Delegated Child",
    });
    const decTree = hub.orchestrator.createDecisionRequest({
      sessionId: rootSess.id,
      title: "Root tree staging grant",
      question: "Grant staging deploy to root tree?",
      options: [
        {
          id: "yes",
          label: "Yes",
          grantBundle: [
            {
              matchedRule: "hub_tool:deploy_release:env:staging",
              targetScope: "*",
              ttlMs: 3_600_000,
            },
          ],
        },
        { id: "no", label: "No" },
      ],
    });
    const treeAnsRes = await fetch(`${baseUrl}/api/v1/decisions/${decTree.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["yes"],
        answeredBy: "owner",
      }),
    });
    expect(treeAnsRes.status).toBe(200);
    const treeAns = (await treeAnsRes.json()) as {
      mintedGrants: Array<{ scopeKind: string; scopeId: string }>;
    };
    expect(treeAns.mintedGrants).toHaveLength(1);
    expect(treeAns.mintedGrants[0]?.scopeKind).toBe("tree");
    expect(treeAns.mintedGrants[0]?.scopeId).toBe(rootSess.rootSessionId);

    const childRun = await hub.tools.invokeTool(childSess.id, "deploy_release", { env: "staging" });
    expect(childRun.ok).toBe(true);
    expect(deployRuns).toBe(3);

    // (c) skipGrantBundle: true mints ZERO grants and subsequent Soft L2 call still prompts
    const sessSkip = hub.orchestrator.createSession({ botId: bot.id, title: "Skip Grant Session" });
    const decSkip = hub.orchestrator.createDecisionRequest({
      sessionId: sessSkip.id,
      title: "Opt-out grant bundle",
      question: "Proceed without minting grants?",
      options: [
        {
          id: "yes",
          label: "Yes",
          grantBundle: [
            { matchedRule: "hub_tool:deploy_release", targetScope: "env:staging", ttlMs: 3_600_000 },
          ],
        },
        { id: "no", label: "No" },
      ],
    });
    const skipRes = await fetch(`${baseUrl}/api/v1/decisions/${decSkip.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["yes"],
        skipGrantBundle: true,
        answeredBy: "owner",
      }),
    });
    expect(skipRes.status).toBe(200);
    const skipJson = (await skipRes.json()) as { mintedGrants: unknown[] };
    expect(skipJson.mintedGrants).toEqual([]);
    expect(hub.orchestrator.listActiveApprovalGrantsForSession(sessSkip.id)).toEqual([]);

    const skipCallP = hub.tools.invokeTool(sessSkip.id, "deploy_release", { env: "staging" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(3);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[2]!.approvalId,
      sessionId: sessSkip.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await skipCallP).ok).toBe(false);

    // (d) Rejects Hard L2 redlines & wildcard rules (both at creation and on tampered DB rows)
    expect(() =>
      hub.orchestrator.createDecisionRequest({
        sessionId: sessUnrelated.id,
        title: "Hard L2 attempt",
        question: "Bad?",
        options: [
          {
            id: "a",
            label: "Send IM",
            grantBundle: [
              { matchedRule: "hub_tool:nous_channel_send", targetScope: "*", ttlMs: 3_600_000 },
            ],
          },
          { id: "b", label: "Cancel" },
        ],
      }),
    ).toThrow(/HARD_L2_CANNOT_BE_BUNDLED|cannot be bundled/i);

    expect(() =>
      hub.orchestrator.createDecisionRequest({
        sessionId: sessUnrelated.id,
        title: "Wildcard attempt",
        question: "Bad?",
        options: [
          {
            id: "a",
            label: "Wildcard",
            grantBundle: [{ matchedRule: "hub_tool:*", targetScope: "*", ttlMs: 3_600_000 }],
          },
          { id: "b", label: "Cancel" },
        ],
      }),
    ).toThrow(/matchedRule|INVALID_DECISION_PARAMS|INVALID_GRANT_BUNDLE_RULE/i);

    // Tamper a pending decision's options_json in SQLite with a Hard L2 rule -> fails before mutating status
    const decTamper = hub.orchestrator.createDecisionRequest({
      sessionId: sessUnrelated.id,
      title: "Tampered option",
      question: "Approve?",
      options: [
        { id: "a", label: "Approve" },
        { id: "b", label: "Cancel" },
      ],
    });
    hub.coreDb.db
      .prepare("UPDATE decision_requests SET options_json = ? WHERE id = ?")
      .run(
        JSON.stringify([
          {
            id: "a",
            label: "Approve",
            grantBundle: [{ matchedRule: "mobile_protected_device", targetScope: "*", ttlMs: 60_000 }],
          },
          { id: "b", label: "Cancel" },
        ]),
        decTamper.id,
      );
    const tamperRes = await fetch(`${baseUrl}/api/v1/decisions/${decTamper.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["a"],
        answeredBy: "owner",
      }),
    });
    expect(tamperRes.status).toBe(400);
    const tamperBody = (await tamperRes.json()) as { error: string; message: string };
    expect(tamperBody.error).toBe("HARD_L2_CANNOT_BE_BUNDLED");
    expect(hub.orchestrator.getDecisionRequest(decTamper.id)?.status).toBe("pending");

    // (e) Expired grant does not authorize subsequent Soft L2 calls
    const sessExpired = hub.orchestrator.createSession({ botId: bot.id, title: "Expired Grant Session" });
    hub.orchestrator.upsertApprovalGrant({
      scopeKind: "tree",
      scopeId: sessExpired.rootSessionId,
      botId: bot.id,
      matchedRule: "hub_tool:deploy_release",
      targetScope: "env:staging",
      grantedBy: "owner:test",
      expiresAt: Date.now() - 10_000,
    });
    expect(
      hub.orchestrator.hasMatchingApprovalGrant(
        sessExpired.id,
        "hub_tool:deploy_release",
        "env:staging",
      ),
    ).toBe(false);
  });
});
