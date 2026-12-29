import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { HubServer } from "./hub-server.js";

describe("Gate 1 Workstream-Scoped Soft L2 Capability Grants on Decision Approval (DecisionOption.grantBundle)", () => {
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

  async function setupHub() {
    const dir = makeDir("nous-decision-grants");
    const apiToken = "nous_decision_grant_test_token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      outboxPollMs: 40,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-dg-1",
      name: "Decision Grant Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-dg-1",
      capabilities: {
        acpProviders: [],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });

    const leadBot = hub.orchestrator.createBot({
      id: "bot-lead-dg",
      name: "LeadBot",
      defaultNodeId: "node-dg-1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerBot = hub.orchestrator.createBot({
      id: "bot-worker-dg",
      name: "WorkerBot",
      defaultNodeId: "node-dg-1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const wsA = hub.orchestrator.createWorkstream({
      title: "Workstream Alpha",
      briefMd: "Ship feature A",
    });
    const wsB = hub.orchestrator.createWorkstream({
      title: "Workstream Beta",
      briefMd: "Ship feature B",
    });

    const parentWsA = hub.orchestrator.createSession({
      botId: leadBot.id,
      workstreamId: wsA.id,
      title: "Lead WS-A",
    });
    const childWsA = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: parentWsA.id,
      workstreamId: wsA.id,
      title: "Worker WS-A",
    });
    const siblingWsA = hub.orchestrator.createSession({
      botId: workerBot.id,
      workstreamId: wsA.id,
      title: "Sibling Worker WS-A",
    });
    const childWsB = hub.orchestrator.createSession({
      botId: workerBot.id,
      workstreamId: wsB.id,
      title: "Worker WS-B",
    });

    const baseUrl = hub.baseUrl;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiToken}`,
    };

    return {
      hub,
      dir,
      apiToken,
      baseUrl,
      authHeaders,
      leadBot,
      workerBot,
      wsA,
      wsB,
      parentWsA,
      childWsA,
      siblingWsA,
      childWsB,
    };
  }

  it("strictly rejects Hard L2 rules and wildcards at both creation (MCP + REST) and answer time", async () => {
    const { hub, baseUrl, authHeaders, parentWsA } = await setupHub();

    const hardRules = [
      "git_push_dangerous",
      "hub_tool:nous_channel_send",
      "system_destructive_cmd",
      "privilege_escalation",
      "invariant_guard:prod-lock",
    ];

    for (const hardRule of hardRules) {
      // 1. REST POST /api/v1/decisions rejects Hard L2 with HTTP 400 HARD_L2_CANNOT_BE_BUNDLED
      const res = await fetch(`${baseUrl}/api/v1/decisions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: parentWsA.id,
          title: "Gate 1 Approval",
          question: "Approve plan?",
          options: [
            {
              id: "approve",
              label: "Approve",
              grantBundle: [{ matchedRule: hardRule }],
            },
            { id: "hold", label: "Hold" },
          ],
        }),
      });
      expect(res.status, `REST should reject ${hardRule}`).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("HARD_L2_CANNOT_BE_BUNDLED");

      // 2. MCP tool nous_ask_decision also rejects Hard L2 with HARD_L2_CANNOT_BE_BUNDLED
      const mcpHard = await hub.tools.invokeTool(parentWsA.id, "nous_ask_decision", {
        title: "Gate 1 Approval",
        question: "Approve plan?",
        options: [
          {
            id: "approve",
            label: "Approve",
            grantBundle: [{ matchedRule: hardRule }],
          },
          { id: "hold", label: "Hold" },
        ],
      });
      expect(mcpHard.ok).toBe(false);
      expect(mcpHard.error).toMatch(/HARD_L2_CANNOT_BE_BUNDLED/);
    }

    // 3. Wildcard matchedRule is rejected at creation
    for (const wildcard of ["*", "git_*", "hub_tool:*", "all"]) {
      const res = await fetch(`${baseUrl}/api/v1/decisions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: parentWsA.id,
          title: "Wildcard attempt",
          question: "Approve?",
          options: [
            { id: "approve", label: "Approve", grantBundle: [{ matchedRule: wildcard }] },
            { id: "hold", label: "Hold" },
          ],
        }),
      });
      expect(res.status, `wildcard ${wildcard} must be rejected`).toBe(400);
    }

    // 4. Answer-time defense-in-depth: even if SQLite options_json is tampered with a Hard L2 rule,
    //    POST /api/v1/decisions/:id/answer rejects with HTTP 400 HARD_L2_CANNOT_BE_BUNDLED and leaves decision pending.
    const validCreate = await fetch(`${baseUrl}/api/v1/decisions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: parentWsA.id,
        title: "Tamper Test",
        question: "Approve?",
        options: [
          {
            id: "approve",
            label: "Approve",
            grantBundle: [{ matchedRule: "git_push_feature" }],
          },
          { id: "hold", label: "Hold" },
        ],
      }),
    });
    expect(validCreate.status).toBe(201);
    const { decision } = (await validCreate.json()) as { decision: { id: string } };

    hub.coreDb.db
      .prepare("UPDATE decision_requests SET options_json = ? WHERE id = ?")
      .run(
        JSON.stringify([
          {
            id: "approve",
            label: "Approve",
            grantBundle: [{ matchedRule: "git_push_dangerous", targetScope: "*", ttlMs: 3_600_000 }],
          },
          { id: "hold", label: "Hold" },
        ]),
        decision.id,
      );

    const tamperAns = await fetch(`${baseUrl}/api/v1/decisions/${decision.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ selectedOptionIds: ["approve"] }),
    });
    expect(tamperAns.status).toBe(400);
    const tamperBody = (await tamperAns.json()) as { error: string };
    expect(tamperBody.error).toBe("HARD_L2_CANNOT_BE_BUNDLED");
    // Decision must remain pending and zero grants minted
    expect(hub.orchestrator.getDecisionRequest(decision.id)?.status).toBe("pending");
    expect(hub.orchestrator.listApprovalGrants()).toHaveLength(0);
  });

  it("atomically mints ws:<workstreamId> tree grants on approval, auto-matches child bots in same workstream, isolates other workstreams, and revokes cleanly", async () => {
    const { hub, baseUrl, apiToken, authHeaders, wsA, parentWsA, childWsA, siblingWsA, childWsB } =
      await setupHub();

    // Register a Soft L2 hub tool so we can prove zero second popup for child bot in same workstream
    let softToolCalls = 0;
    hub.tools.registerTool(
      {
        name: "nous_test_soft_pipeline",
        description: "Soft L2 test pipeline trigger",
        level: "L2",
        group: "core",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
      },
      async () => {
        softToolCalls += 1;
        return { ok: true, calls: softToolCalls };
      },
      (args) => ({
        summary: `Run soft pipeline for ${String(args.target ?? "default")}`,
        matchedRule: "hub_tool:nous_test_soft_pipeline",
      }),
    );

    // Connect UI WS (attach message listener BEFORE open!) to verify grant update broadcast
    const uiFrames: Array<{ scope?: string; event?: { kind?: string; payload?: Record<string, unknown> } }> = [];
    const uiWs = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${apiToken}`);
    uiWs.on("message", (raw) => {
      try {
        uiFrames.push(JSON.parse(String(raw)) as (typeof uiFrames)[number]);
      } catch {
        // ignore non-json
      }
    });
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          uiWs.once("close", () => resolve());
          uiWs.close();
        }),
    );

    // Create Gate 1 decision via nous_ask_decision MCP tool with a 2-item Soft L2 grantBundle
    const ttlMs = 4 * 3_600_000;
    const mcpInvoke = await hub.tools.invokeTool(parentWsA.id, "nous_ask_decision", {
      title: "Gate 1 Plan Approval",
      question: "Approve architecture plan and enable workstream Soft L2 delivery grants?",
      options: [
        {
          id: "approve_plan",
          label: "Approve Plan & Execute",
          recommended: true,
          grantBundle: [
            {
              matchedRule: "git_push_feature",
              targetScope: "feat/gate1",
              ttlMs,
              label: "Push feature branch",
            },
            {
              matchedRule: "hub_tool:nous_test_soft_pipeline",
              targetScope: "*",
              ttlMs,
              label: "Trigger CI test pipeline",
            },
          ],
        },
        {
          id: "revise",
          label: "Request Revision",
        },
      ],
    });
    expect(mcpInvoke.ok).toBe(true);
    const mcpReceipt = mcpInvoke.result as { ok: boolean; decisionId: string };
    expect(mcpReceipt.ok).toBe(true);
    const created = hub.orchestrator.getDecisionRequest(mcpReceipt.decisionId);
    expect(created?.options[0]?.grantBundle).toHaveLength(2);

    const beforeAnswer = Date.now();
    const ansRes = await fetch(`${baseUrl}/api/v1/decisions/${mcpReceipt.decisionId}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["approve_plan"],
        answeredBy: "owner-web",
      }),
    });
    expect(ansRes.status).toBe(200);
    const ansBody = (await ansRes.json()) as {
      ok: boolean;
      decision: { id: string; status: string };
      mintedGrants: Array<{
        id: string;
        scopeKind: string;
        scopeId: string;
        matchedRule: string;
        targetScope: string;
        grantedBy: string;
        expiresAt: number;
      }>;
    };

    expect(ansBody.ok).toBe(true);
    expect(ansBody.decision.status).toBe("answered");
    expect(ansBody.mintedGrants).toHaveLength(2);

    for (const grant of ansBody.mintedGrants) {
      expect(grant.scopeKind).toBe("tree");
      expect(grant.scopeId).toBe(`ws:${wsA.id}`);
      expect(grant.grantedBy).toBe(`owner:decision:${mcpReceipt.decisionId}`);
      expect(grant.expiresAt).toBeGreaterThanOrEqual(beforeAnswer + ttlMs - 1_000);
      expect(grant.expiresAt).toBeLessThanOrEqual(Date.now() + ttlMs + 5_000);
    }

    // Verify UI WS broadcast included approvals_updated with mintedGrants
    await new Promise((r) => setTimeout(r, 40));
    const approvalsFrame = uiFrames.find(
      (f) =>
        f.scope === "durable" &&
        f.event?.kind === "approvals_updated" &&
        f.event?.payload?.reason === "decision_grant_bundle_minted",
    );
    expect(approvalsFrame).toBeDefined();
    expect(approvalsFrame?.event?.payload?.scopeId).toBe(`ws:${wsA.id}`);

    // Verify GET /api/v1/approval-grants exposes the minted grants for L2 Approval Grants Manager
    const listRes = await fetch(`${baseUrl}/api/v1/approval-grants?sessionId=${childWsA.id}`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { grants: Array<{ id: string; matchedRule: string }> };
    expect(listed.grants.map((g) => g.matchedRule).sort()).toEqual([
      "git_push_feature",
      "hub_tool:nous_test_soft_pipeline",
    ]);

    // Delegated child & sibling bots in the SAME workstream automatically match without a popup
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsA.id, "git_push_feature", "feat/gate1")).toBe(true);
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsA.id, "git_push_feature", "feat/other")).toBe(false);
    expect(hub.orchestrator.hasMatchingApprovalGrant(siblingWsA.id, "git_push_feature", "feat/gate1")).toBe(true);
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsA.id, "hub_tool:nous_test_soft_pipeline", "*")).toBe(true);

    // Child bot in ANOTHER workstream MUST NOT match!
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsB.id, "git_push_feature", "feat/gate1")).toBe(false);
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsB.id, "hub_tool:nous_test_soft_pipeline", "*")).toBe(false);

    // Invoke Soft L2 hub tool from childWsA: MUST succeed immediately with ZERO approval popup!
    let popupCount = 0;
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") popupCount += 1;
    });
    cleanups.push(unsub);
    const toolInvoke = await hub.tools.invokeTool(childWsA.id, "nous_test_soft_pipeline", {
      target: "pr-check",
    });
    expect(toolInvoke.ok).toBe(true);
    expect(toolInvoke.result).toEqual({ ok: true, calls: 1 });
    expect(popupCount).toBe(0);

    // 1-click revocation via DELETE /api/v1/approval-grants/:id immediately invalidates grant
    const gitGrant = ansBody.mintedGrants.find((g) => g.matchedRule === "git_push_feature")!;
    const revRes = await fetch(`${baseUrl}/api/v1/approval-grants/${gitGrant.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(revRes.status).toBe(200);
    expect(hub.orchestrator.hasMatchingApprovalGrant(parentWsA.id, "git_push_feature", "feat/gate1")).toBe(false);
    expect(hub.orchestrator.hasMatchingApprovalGrant(childWsA.id, "git_push_feature", "feat/gate1")).toBe(false);
  });

  it("supports skipGrantBundle: true to approve without minting grants, and falls back to rootSessionId when session has no workstreamId", async () => {
    const { hub, baseUrl, authHeaders, leadBot, workerBot, parentWsA } = await setupHub();

    // 1. skipGrantBundle: true approves decision without minting any grants
    const createSkip = await fetch(`${baseUrl}/api/v1/decisions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: parentWsA.id,
        title: "Opt-out Test",
        question: "Approve without bundled grants?",
        options: [
          {
            id: "approve",
            label: "Approve",
            grantBundle: [{ matchedRule: "rm_recursive_force", targetScope: "*", ttlMs: 3_600_000 }],
          },
          { id: "cancel", label: "Cancel" },
        ],
      }),
    });
    expect(createSkip.status).toBe(201);
    const { decision: skipDec } = (await createSkip.json()) as { decision: { id: string } };

    const skipAns = await fetch(`${baseUrl}/api/v1/decisions/${skipDec.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        selectedOptionIds: ["approve"],
        skipGrantBundle: true,
      }),
    });
    expect(skipAns.status).toBe(200);
    const skipBody = (await skipAns.json()) as {
      ok: boolean;
      decision: { status: string };
      mintedGrants: unknown[];
    };
    expect(skipBody.decision.status).toBe("answered");
    expect(skipBody.mintedGrants).toEqual([]);
    expect(hub.orchestrator.hasMatchingApprovalGrant(parentWsA.id, "rm_recursive_force", "*")).toBe(false);

    // 2. Non-workstream session falls back to scopeId = session.rootSessionId
    const standaloneRoot = hub.orchestrator.createSession({
      botId: leadBot.id,
      title: "Standalone Root",
    });
    const standaloneChild = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: standaloneRoot.id,
      title: "Standalone Child",
    });
    const unrelatedRoot = hub.orchestrator.createSession({
      botId: workerBot.id,
      title: "Unrelated Root",
    });

    const createTree = await fetch(`${baseUrl}/api/v1/decisions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: standaloneRoot.id,
        title: "Root-Scoped Tree Grant",
        question: "Approve?",
        options: [
          {
            id: "go",
            label: "Go",
            grantBundle: [{ matchedRule: "git_push_feature", ttlMs: 2 * 3_600_000 }],
          },
          { id: "no", label: "No" },
        ],
      }),
    });
    expect(createTree.status).toBe(201);
    const { decision: treeDec } = (await createTree.json()) as { decision: { id: string } };

    const treeAns = await fetch(`${baseUrl}/api/v1/decisions/${treeDec.id}/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ selectedOptionIds: ["go"] }),
    });
    expect(treeAns.status).toBe(200);
    const treeBody = (await treeAns.json()) as {
      mintedGrants: Array<{ scopeKind: string; scopeId: string; matchedRule: string }>;
    };
    expect(treeBody.mintedGrants).toHaveLength(1);
    expect(treeBody.mintedGrants[0]).toMatchObject({
      scopeKind: "tree",
      scopeId: standaloneRoot.rootSessionId,
      matchedRule: "git_push_feature",
    });
    expect(hub.orchestrator.hasMatchingApprovalGrant(standaloneChild.id, "git_push_feature", "*")).toBe(true);
    expect(hub.orchestrator.hasMatchingApprovalGrant(unrelatedRoot.id, "git_push_feature", "*")).toBe(false);
  });
});
