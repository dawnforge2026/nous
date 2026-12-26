import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Wave A1 Hub: Hard L2 nous_channel_send, ControlledToolGateway allow_tree & nous_bot_delegate inheritedSoftGrants", () => {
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

  it("enforces Hard L2 on nous_channel_send, propagates Soft L2 allow_tree across sessions, and strictly intersection-checks delegated inheritedSoftGrants", async () => {
    const dir = makeDir("nous-hub-a1");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_hub_a1_token",
      outboxPollMs: 40,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-hub-a1",
      name: "Hub A1 Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-a1",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const parentBot = hub.orchestrator.createBot({
      id: "bot-parent-a1",
      name: "ParentBot",
      defaultNodeId: "node-hub-a1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerBot = hub.orchestrator.createBot({
      id: "bot-worker-a1",
      name: "WorkerBot",
      defaultNodeId: "node-hub-a1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const parentSess = hub.orchestrator.createSession({ botId: parentBot.id, title: "Parent" });
    const childSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: parentSess.id,
      title: "Child",
    });
    const unrelatedSess = hub.orchestrator.createSession({ botId: workerBot.id, title: "Unrelated" });

    // Register a mock channel adapter so nous_channel_send succeeds once approved
    let channelSentCount = 0;
    hub.channels.register({
      id: "mock-ch",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: false,
        attachments: false,
        recall: true,
        maxMessageBytes: 4000,
      },
      async start() {},
      async stop() {},
      async send() {
        channelSentCount++;
        return { externalMessageId: `msg-${channelSentCount}` };
      },
    });

    const approvals: Array<{
      approvalId: string;
      sessionId: string;
      matchedRule?: string;
      denyAllowSession?: boolean;
      riskTier?: string;
    }> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push(evt.payload as (typeof approvals)[number]);
      }
    });
    cleanups.push(unsub);

    // 1. nous_channel_send is Hard L2 (`denyAllowSession: true`): resolving with `allow_session` MUST NOT cache!
    const send1 = hub.tools.invokeTool(parentSess.id, "nous_channel_send", {
      channelId: "mock-ch",
      conversationKey: "conv-1",
      markdown: "First message",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      matchedRule: "hub_tool:nous_channel_send",
      denyAllowSession: true,
      riskTier: "hard_l2",
    });
    hub.orchestrator.resolveApproval({
      approvalId: approvals[0]!.approvalId,
      sessionId: parentSess.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await send1).ok).toBe(true);
    expect(channelSentCount).toBe(1);

    // Second nous_channel_send MUST still prompt (Hard L2 never caches)
    const send2 = hub.tools.invokeTool(parentSess.id, "nous_channel_send", {
      channelId: "mock-ch",
      conversationKey: "conv-1",
      markdown: "Second message",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(2);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[1]!.approvalId,
      sessionId: parentSess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await send2).ok).toBe(true);
    expect(channelSentCount).toBe(2);

    // 2. Soft L2 Hub tool resolved with `allow_tree` auto-allows childSess, NOT unrelatedSess
    let softRuns = 0;
    hub.tools.registerTool(
      {
        name: "soft_hub_cleanup",
        description: "Soft L2 cleanup tool",
        level: "L2",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
      },
      async () => {
        softRuns++;
        return { cleaned: true };
      },
      () => ({
        summary: "Cleanup soft resource",
        matchedRule: "hub_tool:soft_hub_cleanup",
      }),
    );

    const soft1 = hub.tools.invokeTool(parentSess.id, "soft_hub_cleanup", { target: "a" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(3);
    expect(approvals[2]).toMatchObject({
      matchedRule: "hub_tool:soft_hub_cleanup",
      denyAllowSession: false,
      riskTier: "soft_l2",
    });
    hub.orchestrator.resolveApproval({
      approvalId: approvals[2]!.approvalId,
      sessionId: parentSess.id,
      decision: "allow_tree",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await soft1).ok).toBe(true);
    expect(softRuns).toBe(1);

    // Child under same rootSessionId runs with 0 prompts!
    const softChild = await hub.tools.invokeTool(childSess.id, "soft_hub_cleanup", { target: "b" });
    expect(softChild.ok).toBe(true);
    expect(softRuns).toBe(2);
    expect(approvals).toHaveLength(3);

    // Unrelated session is NOT in the tree -> MUST prompt!
    const softUnrelated = hub.tools.invokeTool(unrelatedSess.id, "soft_hub_cleanup", { target: "c" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(4);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[3]!.approvalId,
      sessionId: unrelatedSess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await softUnrelated).ok).toBe(false);

    // 3. Delegation MCP tools (`nous_bot_delegate` & `nous_bot_delegate_batch`) `inheritedSoftGrants`:
    //    strictly intersection-checks owner-approved caller lane grants (cannot self-mint unapproved or Hard L2 rules!)
    hub.orchestrator.grantApproval({
      scopeKind: "lane",
      scopeId: parentSess.logicalLaneId,
      botId: parentBot.id,
      matchedRule: "git_push_feature",
      targetScope: "fix/delegated-a1",
      grantedBy: "owner",
    });

    const delRes = await hub.tools.invokeTool(parentSess.id, "nous_bot_delegate", {
      targetBot: workerBot.id,
      prompt: "Push the verified feature branch",
      cwd: dir,
      inheritedSoftGrants: [
        "git_push_feature", // approved on caller lane -> MUST inherit!
        "rm_recursive_force", // NOT approved on caller -> MUST NOT self-mint!
        "privilege_escalation", // Hard L2 -> MUST NEVER inherit!
        "git_push_dangerous", // Hard L2 -> MUST NEVER inherit!
      ],
    });
    expect(delRes.ok).toBe(true);
    const delResult = delRes.result as {
      childSessionId: string;
      inheritedSoftGrants?: string[];
    };
    expect(delResult.inheritedSoftGrants).toEqual(["git_push_feature:fix/delegated-a1"]);

    const childGrants = hub.orchestrator.listActiveApprovalGrantsForSession(delResult.childSessionId);
    expect(
      childGrants.some(
        (g) => g.matchedRule === "git_push_feature" && g.targetScope === "fix/delegated-a1",
      ),
    ).toBe(true);
    expect(childGrants.some((g) => g.matchedRule === "rm_recursive_force")).toBe(false);
    expect(childGrants.some((g) => g.matchedRule === "privilege_escalation")).toBe(false);
    expect(childGrants.some((g) => g.matchedRule === "git_push_dangerous")).toBe(false);

    // Batch delegation also enforces strict intersection per task
    const batchRes = await hub.tools.invokeTool(parentSess.id, "nous_bot_delegate_batch", {
      tasks: [
        {
          targetBot: workerBot.id,
          prompt: "Batch task 1",
          cwd: dir,
          inheritedSoftGrants: ["git_push_feature", "privilege_escalation"],
        },
        {
          targetBot: workerBot.id,
          prompt: "Batch task 2",
          cwd: dir,
          inheritedSoftGrants: ["rm_recursive_force"],
        },
      ],
    });
    expect(batchRes.ok).toBe(true);
    const batchResult = batchRes.result as {
      tasks: Array<{ childSessionId: string; inheritedSoftGrants?: string[] }>;
    };
    expect(batchResult.tasks).toHaveLength(2);
    expect(batchResult.tasks[0]?.inheritedSoftGrants).toEqual(["git_push_feature:fix/delegated-a1"]);
    expect(batchResult.tasks[1]?.inheritedSoftGrants).toBeUndefined();
  });
});
