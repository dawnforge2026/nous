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
});
