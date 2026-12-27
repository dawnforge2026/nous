import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "@nous/core-engine";
import { ControlledToolGateway } from "./controlled-tools.js";

describe("@nous/hub ControlledToolGateway (MCP-over-ACP L2 isolation)", () => {
  it("enforces session-scoped HMAC tokens, blocks L1/L2 in L0 sessions, and suspends L2 until owner approval", async () => {
    const coreDb = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n1",
      name: "N1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = orch.createBot({
      name: "dev",
      defaultNodeId: "n1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    const sessOwner = orch.createSession({ botId: bot.id });
    const sessGuest = orch.createSession({ botId: bot.id });

    // Record L0 turn for guest session
    orch.submitTurn({
      callerId: "channel:feishu",
      requestId: "guest-req-1",
      sessionId: sessGuest.id,
      cwd: "/tmp",
      userPrompt: "Guest message",
      permissionLevel: "L0",
    });

    const gateway = new ControlledToolGateway(orch, bus, "hub-secret-key", 5000);
    let secretActionRuns = 0;

    gateway.registerTool(
      {
        name: "secret_deploy",
        description: "Deploy using Hub-only credentials",
        level: "L2",
        inputSchema: { type: "object", properties: { env: { type: "string" } } },
      },
      async (args) => {
        secretActionRuns++;
        return { deployedTo: args.env, usedHubCredential: true };
      },
    );

    // 1. Token is scoped strictly to one session
    const tokOwner = gateway.signSessionToken(sessOwner.id);
    expect(gateway.verifySessionToken(sessOwner.id, tokOwner)).toBe(true);
    expect(gateway.verifySessionToken(sessGuest.id, tokOwner)).toBe(false);
    expect(gateway.verifySessionToken(sessOwner.id, `${tokOwner}tamper`)).toBe(false);

    // 2. Guest L0 session is hard-blocked from calling L2 tool
    const guestCall = await gateway.handleMcpJsonRpc(sessGuest.id, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "secret_deploy", arguments: { env: "prod" } },
    });
    const guestRes = guestCall.result as { isError: boolean; content: Array<{ text: string }> };
    expect(guestRes.isError).toBe(true);
    expect(guestRes.content[0]?.text).toContain("FORBIDDEN_BY_L0_POLICY");
    expect(secretActionRuns).toBe(0);

    // 3. Owner session calling L2 tool suspends until owner resolves approval
    let capturedApprovalId: string | null = null;
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        capturedApprovalId = (evt.payload as { approvalId: string }).approvalId;
      }
    });

    const pendingCall = gateway.handleMcpJsonRpc(sessOwner.id, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "secret_deploy", arguments: { env: "staging" } },
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(capturedApprovalId).toBeTruthy();
    expect(secretActionRuns).toBe(0); // Still suspended!

    orch.resolveApproval({
      approvalId: capturedApprovalId!,
      sessionId: sessOwner.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });

    const okCall = await pendingCall;
    const okRes = okCall.result as { isError: boolean; content: Array<{ text: string }> };
    expect(okRes.isError).toBe(false);
    expect(okRes.content[0]?.text).toContain("staging");
    expect(secretActionRuns).toBe(1);

    unsub();
    gateway.dispose();
    coreDb.close();
  });

  it("supports dynamic resolveLevel L2 escalation and releases sessionAllowedL2 via clearSessionState", async () => {
    const coreDb = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n1",
      name: "N1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = orch.createBot({
      name: "dev2",
      defaultNodeId: "n1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    const sess = orch.createSession({ botId: bot.id });
    const gateway = new ControlledToolGateway(orch, bus, "hub-secret-key-2", 5000);

    let runs = 0;
    gateway.registerTool(
      {
        name: "dynamic_rm",
        description: "Remove item; force escalates to L2",
        level: "L1",
        inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
      },
      async (args, ctx) => {
        runs++;
        return { forced: Boolean(args.force), isReadOnlyL0: ctx.isReadOnlyL0 };
      },
      () => ({ summary: "Force delete" }),
      { resolveLevel: (args) => (args.force === true ? "L2" : "L1") },
    );

    // Non-force executes immediately at L1
    const safeRes = await gateway.invokeTool(sess.id, "dynamic_rm", { force: false });
    expect(safeRes.ok).toBe(true);
    expect(runs).toBe(1);

    // Force escalates to L2 and caches allow_session until clearSessionState
    const approvals: string[] = [];
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push((evt.payload as { approvalId: string }).approvalId);
      }
    });

    const p1 = gateway.invokeTool(sess.id, "dynamic_rm", { force: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(approvals).toHaveLength(1);
    orch.resolveApproval({
      approvalId: approvals[0]!,
      sessionId: sess.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await p1).ok).toBe(true);
    expect(runs).toBe(2);

    // Second force call hits sessionAllowedL2 cache without new approval
    const p2 = await gateway.invokeTool(sess.id, "dynamic_rm", { force: true });
    expect(p2.ok).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(runs).toBe(3);

    // Clearing session state evicts cached allow_session so next force call requires fresh approval
    gateway.clearSessionState(sess.id);
    const p3 = gateway.invokeTool(sess.id, "dynamic_rm", { force: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(approvals).toHaveLength(2);
    orch.resolveApproval({
      approvalId: approvals[1]!,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const r3 = await p3;
    expect(r3.ok).toBe(false);
    expect(r3.error).toContain("L2_APPROVAL_REJECTED");

    unsub();
    gateway.dispose();
    coreDb.close();
  });

  it("[BE-NEW-P1-1] prevents resolveLevel level downgrade and escalates truthy non-boolean force to L2", async () => {
    const hostPlatform =
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
    const coreDb = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n-p1-1",
      name: "N-P1-1",
      platform: hostPlatform,
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = orch.createBot({
      name: "dev-p1-1",
      defaultNodeId: "n-p1-1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    const sess = orch.createSession({ botId: bot.id });
    const gateway = new ControlledToolGateway(orch, bus, "hub-secret-p1-1", 5000);

    let runs = 0;
    gateway.registerTool(
      {
        name: "strict_rm",
        description: "Strict boolean force check with Boolean(force) L2 escalation",
        level: "L1",
        inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
      },
      async (args) => {
        if (args.force !== undefined && typeof args.force !== "boolean") {
          throw new Error("INVALID_ARGUMENT: `force` must be a boolean");
        }
        runs++;
        return { forced: args.force === true };
      },
      () => ({ summary: "Force remove" }),
      { resolveLevel: (args) => (Boolean(args.force) ? "L2" : "L1") },
    );

    // Also verify a tool with spec.level="L2" cannot be downgraded to L1 by resolveLevel
    gateway.registerTool(
      {
        name: "always_l2",
        description: "Spec L2 must never downgrade",
        level: "L2",
        inputSchema: { type: "object", properties: {} },
      },
      async () => ({ ok: true }),
      () => ({ summary: "Always L2" }),
      { resolveLevel: () => "L1" },
    );

    const approvals: string[] = [];
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push((evt.payload as { approvalId: string }).approvalId);
      }
    });

    // force: "true" and force: 1 MUST escalate to L2 AND fail strict boolean validation even if approved
    for (const badForce of ["true", 1] as unknown[]) {
      const prevLen = approvals.length;
      const pending = gateway.invokeTool(sess.id, "strict_rm", { force: badForce });
      await new Promise((r) => setTimeout(r, 20));
      expect(approvals.length).toBe(prevLen + 1);
      orch.resolveApproval({
        approvalId: approvals[approvals.length - 1]!,
        sessionId: sess.id,
        decision: "allow_once",
        resolvedBy: "owner",
        dispatchToNode: false,
      });
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.error).toContain("INVALID_ARGUMENT");
    }
    expect(runs).toBe(0);

    // always_l2 cannot be downgraded to L1 by resolveLevel returning "L1"
    const l2Pending = gateway.invokeTool(sess.id, "always_l2", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(approvals.length).toBe(3);
    orch.resolveApproval({
      approvalId: approvals[2]!,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const l2Res = await l2Pending;
    expect(l2Res.ok).toBe(false);
    expect(l2Res.error).toContain("L2_APPROVAL_REJECTED");

    unsub();
    gateway.dispose();
    coreDb.close();
  });

  it("[BE-P1-3] redacts ghu_, 15-char ghp_, Telegram bot tokens, and truncated PEM headers before persisting L2 approval requests", async () => {
    const hostPlatform =
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
    const coreDb = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n-redact",
      name: "N-Redact",
      platform: hostPlatform,
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = orch.createBot({
      name: "dev-redact",
      defaultNodeId: "n-redact",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    const sess = orch.createSession({ botId: bot.id });
    const gateway = new ControlledToolGateway(orch, bus, "hub-secret-redact", 5000);

    const ghuToken = "ghu_1234567890abcdef";
    const shortGhpToken = "ghp_1234567890abcde";
    const telegramToken = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const truncatedPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtrunc";

    let handlerSawRaw = "";
    gateway.registerTool(
      {
        name: "sensitive_tool",
        description: "L2 tool with secret arguments",
        level: "L2",
        inputSchema: { type: "object", properties: { cmd: { type: "string" } } },
      },
      async (args) => {
        handlerSawRaw = String(args.cmd ?? "");
        return { ok: true };
      },
      (args) => ({
        summary: `Run ${String(args.cmd)}`,
        commandPreview: `preview ${String(args.cmd)}`,
        matchedRule: "hub_tool:sensitive_tool",
        matchedSnippet: `snippet ${String(args.cmd)}`,
      }),
    );

    const pendingPayloads: Array<Record<string, unknown>> = [];
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        pendingPayloads.push(evt.payload as Record<string, unknown>);
      }
    });

    const combined = `${ghuToken} ${shortGhpToken} ${telegramToken} ${truncatedPem}`;
    const callPromise = gateway.invokeTool(sess.id, "sensitive_tool", {
      cmd: combined,
      nested: { pem: truncatedPem },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(pendingPayloads).toHaveLength(1);

    const persistedStr = JSON.stringify(pendingPayloads[0]);
    expect(persistedStr).not.toContain(ghuToken);
    expect(persistedStr).not.toContain(shortGhpToken);
    expect(persistedStr).not.toContain(telegramToken);
    expect(persistedStr).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(persistedStr).toContain("[REDACTED_SECRET]");

    const dbApprovals = orch.listPendingApprovals(10);
    const dbStr = JSON.stringify(dbApprovals);
    expect(dbStr).not.toContain(ghuToken);
    expect(dbStr).not.toContain(shortGhpToken);
    expect(dbStr).not.toContain(telegramToken);
    expect(dbStr).not.toContain("BEGIN RSA PRIVATE KEY");

    orch.resolveApproval({
      approvalId: String(pendingPayloads[0]!.approvalId),
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const res = await callPromise;
    expect(res.ok).toBe(true);
    // Handler still receives original args unmodified
    expect(handlerSawRaw).toBe(combined);

    unsub();
    gateway.dispose();
    coreDb.close();
  });

  it("evaluates merged Node + Bot approvalRules.ruleOverrides for Soft L2 Hub tools while keeping Hard L2 immutable", async () => {
    const coreDb = new CoreDatabase(":memory:");
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n-ovr",
      name: "NodeOvr",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });

    const bot = orch.createBot({
      name: "OverrideBot",
      defaultNodeId: "n-ovr",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
      approvalRules: {
        ruleOverrides: {
          "hub_tool:soft_action_tool:fast": "allow_l1",
          "hub_tool:soft_action_tool:strict": "hard_l2",
        },
      },
    });
    const sess = orch.createSession({ botId: bot.id });

    // Node-level ruleOverrides provides base fallback for bare tool name and tries to downgrade Hard L2
    const gateway = new ControlledToolGateway(orch, bus, "hub-secret-ovr", 5000, undefined, (nodeId) =>
      nodeId === "n-ovr"
        ? {
            safeCleanRoots: [],
            protectedBranchPatterns: ["main"],
            ruleOverrides: {
              bare_soft_tool: "allow_l1",
              "hub_tool:nous_channel_send": "allow_l1",
            },
          }
        : undefined,
    );

    const calls: string[] = [];
    gateway.registerTool(
      {
        name: "soft_action_tool",
        description: "Soft L2 scoped tool",
        level: "L2",
        inputSchema: { type: "object", properties: { op: { type: "string" } } },
      },
      async (args) => {
        calls.push(`soft:${String(args.op)}`);
        return { ok: true, op: args.op };
      },
      (args) => ({
        summary: `Run soft_action_tool(${String(args.op)})`,
        matchedRule: `hub_tool:soft_action_tool:${String(args.op)}`,
      }),
      {
        resolveLevel: (args) => ({
          level: "L2",
          approvalScopeKey: String(args.op),
          denyAllowSession: false,
        }),
      },
    );

    gateway.registerTool(
      {
        name: "bare_soft_tool",
        description: "Node-overridden Soft L2 tool",
        level: "L2",
        inputSchema: { type: "object", properties: {} },
      },
      async () => {
        calls.push("bare");
        return { ok: true };
      },
    );

    gateway.registerTool(
      {
        name: "nous_channel_send",
        description: "Immutable Hard L2 outbound send",
        level: "L2",
        inputSchema: { type: "object", properties: {} },
      },
      async () => {
        calls.push("channel");
        return { ok: true };
      },
    );

    // 1. Exact matchedRule override `"allow_l1"` bypasses L2 approval
    const fastRes = await gateway.invokeTool(sess.id, "soft_action_tool", { op: "fast" });
    expect(fastRes.ok).toBe(true);
    expect(fastRes.approvalId).toBeUndefined();
    expect(orch.listPendingApprovals(10)).toHaveLength(0);

    // 2. Node-level bare toolName override `"allow_l1"` also bypasses L2 approval
    const bareRes = await gateway.invokeTool(sess.id, "bare_soft_tool", {});
    expect(bareRes.ok).toBe(true);
    expect(bareRes.approvalId).toBeUndefined();
    expect(orch.listPendingApprovals(10)).toHaveLength(0);

    // 3. Override `"hard_l2"` upgrades Soft L2 tool to `denyAllowSession: true` + `riskTier: "hard_l2"`
    const strictPromise = gateway.invokeTool(sess.id, "soft_action_tool", { op: "strict" });
    await new Promise((r) => setTimeout(r, 20));
    const strictPending = orch.listPendingApprovals(10);
    expect(strictPending).toHaveLength(1);
    expect(strictPending[0]?.denyAllowSession).toBe(true);
    expect(strictPending[0]?.riskTier).toBe("hard_l2");
    orch.resolveApproval({
      approvalId: strictPending[0]!.approvalId,
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await strictPromise).ok).toBe(true);

    // 4. Immutable Hard L2 (`nous_channel_send`) CANNOT be downgraded even with Node `ruleOverrides["hub_tool:nous_channel_send"] = "allow_l1"`!
    const channelPromise = gateway.invokeTool(sess.id, "nous_channel_send", {});
    await new Promise((r) => setTimeout(r, 20));
    const channelPending = orch.listPendingApprovals(10);
    expect(channelPending).toHaveLength(1);
    expect(channelPending[0]?.toolName).toBe("nous_channel_send");
    expect(channelPending[0]?.denyAllowSession).toBe(true);
    expect(channelPending[0]?.riskTier).toBe("hard_l2");
    orch.resolveApproval({
      approvalId: channelPending[0]!.approvalId,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const channelRes = await channelPromise;
    expect(channelRes.ok).toBe(false);
    expect(channelRes.error).toContain("L2_APPROVAL_REJECTED");
    expect(calls).toEqual(["soft:fast", "bare", "soft:strict"]);

    gateway.dispose();
    coreDb.close();
  });
});
