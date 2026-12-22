import { describe, expect, it } from "vitest";
import {
  ApprovalRequestSchema,
  CanonicalTurnEventSchema,
  InboundEnvelopeSchema,
  NodeRegisterParamsSchema,
  PolicyConfigSchema,
  ProviderCapabilitiesSchema,
  RpcMethodSchemas,
  RunTurnParamsSchema,
} from "./index.js";

describe("@nous/protocol schemas", () => {
  it("validates node.register with reconnect activeRuns and cross-platform capabilities", () => {
    const parsed = NodeRegisterParamsSchema.parse({
      nodeId: "node-win-01",
      name: "Workstation Windows",
      platform: "win32",
      arch: "x64",
      capabilities: {
        acpProviders: ["agy-acp", "codex-acp", "claude-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "windows-alpha",
        cow: "none",
      },
      allowedRoots: ["C:\\work\\repos"],
      activeRuns: [
        { runId: "run-1", sessionId: "sess-1", generation: 2, lastEventSeq: 14 },
      ],
      challengeSignature: "ed25519_sig_base64",
    });

    expect(parsed.platform).toBe("win32");
    expect(parsed.activeRuns).toHaveLength(1);
    expect(parsed.capabilities.osSandbox).toBe("windows-alpha");
  });

  it("enforces honest provider capabilities and rejects missing fields", () => {
    const valid = ProviderCapabilitiesSchema.parse({
      supportsSteer: true,
      supportsEffort: true,
      supportsNativeResume: true,
      supportsToolInterception: true,
      supportsNativeRollback: false,
      supportsMcpOverAcp: true,
    });
    expect(valid.supportsNativeRollback).toBe(false);

    expect(() =>
      ProviderCapabilitiesSchema.parse({
        supportsSteer: true,
      }),
    ).toThrow();
  });

  it("validates L2 approval requests and default non-owner policy guard", () => {
    const policy = PolicyConfigSchema.parse({});
    expect(policy.nonOwnerMode).toBe("ignore");
    expect(policy.maxDelegationDepth).toBe(3);

    const req = ApprovalRequestSchema.parse({
      approvalId: "appr-1",
      sessionId: "sess-1",
      runId: "run-1",
      generation: 3,
      source: "hub_controlled_tool",
      level: "L2",
      toolName: "git.push",
      summary: "Push branch feature/auth to origin",
      commandPreview: "git push origin feature/auth",
      createdAt: Date.now(),
    });
    expect(req.source).toBe("hub_controlled_tool");
  });

  it("validates channel InboundEnvelope with artifact attachments and isOwner", () => {
    const env = InboundEnvelopeSchema.parse({
      channelId: "feishu",
      idempotencyKey: "om_123456",
      conversationKey: "oc_group_1",
      threadKey: "omt_99",
      sender: { id: "ou_owner", name: "Alice", isOwner: true },
      text: "Check this screenshot",
      attachments: [
        {
          kind: "image",
          artifactId: "art_001",
          mime: "image/png",
          filename: "bug.png",
        },
      ],
      timestamp: Date.now(),
    });
    expect(env.sender.isOwner).toBe(true);
    expect(env.attachments[0]?.artifactId).toBe("art_001");
  });

  it("validates canonical events and RPC method table", () => {
    const evt = CanonicalTurnEventSchema.parse({
      type: "checkpoint",
      turnIndex: 4,
      refName: "refs/agentos/checkpoints/sess-1/turn/4",
      commitOid: "eea093f897bee60f9cc17be7da0ce0b8f359a389",
    });
    expect(evt.type).toBe("checkpoint");

    const runTurn = RunTurnParamsSchema.parse({
      runId: "run-99",
      sessionId: "sess-1",
      generation: 1,
      provider: "codex-acp",
      model: "gpt-5-codex",
      cwd: "/workspace/repo",
      userPrompt: "Fix tests",
    });
    expect(runTurn.effort).toBe("medium");
    expect(RpcMethodSchemas["browser.stream_ack"].parse({ sessionId: "s1", seq: 7 }).seq).toBe(7);
  });
});
