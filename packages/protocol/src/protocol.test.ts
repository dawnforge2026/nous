import { describe, expect, it } from "vitest";
import {
  ApprovalRequestSchema,
  assertProfilesPhysicallyIsolated,
  BinaryManifestSchema,
  buildDefaultProfileConfig,
  CanonicalTurnEventSchema,
  CronJobSchema,
  ensureProfilesPhysicallyIsolated,
  InboundEnvelopeSchema,
  InvariantEntrySchema,
  McpServerConfigSchema,
  NodeRegisterParamsSchema,
  PolicyConfigSchema,
  ProviderCapabilitiesSchema,
  RpcMethodSchemas,
  RunTurnParamsSchema,
  SkillDraftSchema,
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
    expect(runTurn.mcpServers).toEqual([]);
    expect(RpcMethodSchemas["browser.stream_ack"].parse({ sessionId: "s1", seq: 7 }).seq).toBe(7);
  });

  it("validates Phase 2 knowledge, skill_drafts, MCP-over-ACP, and cron schemas", () => {
    const inv = InvariantEntrySchema.parse({
      id: "inv-1",
      rule: "Never mutate .git/index during checkpoint capture",
      verifiedAt: "2026-12-22",
    });
    expect(inv.verifiedAt).toBe("2026-12-22");
    expect(() =>
      InvariantEntrySchema.parse({ id: "inv-bad", rule: "x", verifiedAt: "bad-date" }),
    ).toThrow();

    const draft = SkillDraftSchema.parse({
      id: "draft-1",
      kind: "skill",
      sourceSession: "sess-1",
      title: "git-racy-checkpoint-fix",
      contentMd: "---\nname: git-racy-checkpoint-fix\ndescription: Fix racy git\n---\nBody",
      status: "proposed",
      createdAt: Date.now(),
    });
    expect(draft.kind).toBe("skill");

    const mcp = McpServerConfigSchema.parse({
      type: "http",
      name: "nous-hub",
      url: "http://127.0.0.1:8787/mcp/v1/sessions/sess-1",
      headers: [{ name: "authorization", value: "Bearer session_token" }],
    });
    expect(mcp.type).toBe("http");

    const cron = CronJobSchema.parse({
      id: "cron-1",
      name: "nightly-compaction",
      cronExpr: "0 3 * * *",
      kind: "compaction",
      createdAt: Date.now(),
    });
    expect(cron.enabled).toBe(true);
  });

  it("enforces 100% physical isolation between work and home profiles and catches shared paths or ports", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-iso-test" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-iso-test" });

    expect(work.channels.enabled).toContain("feishu");
    expect(home.channels.enabled).toContain("telegram");
    expect(assertProfilesPhysicallyIsolated([work, home])).toEqual({ isolated: true, violations: [] });
    expect(() => ensureProfilesPhysicallyIsolated([work, home])).not.toThrow();

    // Tamper: share SQLite DB and Hub port -> MUST fail!
    const leakyHome = {
      ...home,
      hub: { ...home.hub, port: work.hub.port },
      paths: { ...home.paths, dbPath: work.paths.dbPath, credentialsFile: work.paths.credentialsFile },
    };
    const report = assertProfilesPhysicallyIsolated([work, leakyHome]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("shared Hub port"))).toBe(true);
    expect(report.violations.some((v) => v.includes("paths.dbPath"))).toBe(true);
    expect(report.violations.some((v) => v.includes("paths.credentialsFile"))).toBe(true);
    expect(() => ensureProfilesPhysicallyIsolated([work, leakyHome])).toThrow(/isolation violated/i);

    const parsedManifest = BinaryManifestSchema.parse({
      schemaVersion: 1,
      updatedAt: "2026-12-22T00:00:00Z",
      npmPackages: { "agent-browser": { version: "0.45.1", license: "Apache-2.0", role: "browser" } },
      standaloneBinaries: {
        "herdr-core": {
          version: "0.1.23",
          license: "Apache-2.0",
          role: "pty",
          targets: {
            "linux-x86_64": {
              url: "https://example.com/hc.tar.gz",
              sha256: "a".repeat(64),
            },
          },
        },
      },
    });
    expect(parsedManifest.standaloneBinaries["herdr-core"]?.version).toBe("0.1.23");
  });
});
