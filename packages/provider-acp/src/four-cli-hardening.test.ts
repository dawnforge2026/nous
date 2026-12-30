import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpProviderAdapter,
  AcpTurnError,
  AcpWarmPool,
  buildAgyAcpLaunchConfig,
  buildClaudeAcpLaunchConfig,
  buildCodexAcpLaunchConfig,
  buildPiAcpLaunchConfig,
  CODEX_USER_APPROVALS_REVIEWER_ARGS,
  DEFAULT_AGY_SANDBOX_MACH_LOOKUP,
  discoverInstalledAcpProviders,
  enrichSandboxSpecForCwd,
  extractExtraConfigOptionsFromAcp,
  extractModesFromAcp,
  hasCodexApprovalsReviewerInConfigEnv,
  hasCodexApprovalsReviewerOverride,
  mapDecisionToAcpOption,
  mergeCodexNonBypassConfigEnv,
  resolveEffectiveSpawnArgs,
  resolveEffectiveSpawnEnv,
  type AcpApprovalPrompt,
} from "./index.js";

const FOUR_CLI_PROVIDERS = ["agy-acp", "claude-acp", "codex-acp", "pi-acp"] as const;

describe("PR-A 4-CLI Hardening: Codex modes/collaboration_mode, L0 fail-closed, reject fail-closed, locations, sandbox carve-outs", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("classifies real codex-acp modes accurately and preserves collaboration_mode (plan) across extractModesFromAcp and extractExtraConfigOptionsFromAcp", () => {
    const codexModes = {
      currentModeId: "agent",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
    };
    const codexConfigOptions = [
      {
        id: "collaboration_mode",
        name: "Collaboration Mode",
        category: "mode",
        type: "select" as const,
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select" as const,
        currentValue: "high",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];

    const extracted = extractModesFromAcp({
      modes: codexModes,
      configOptions: codexConfigOptions,
    });
    // Preserves permission-tier currentModeId (`agent`) rather than clobbering with `collaboration_mode: "default"`
    expect(extracted.currentModeId).toBe("agent");
    expect(extracted.availableModes.map((m) => [m.id, m.semantic, m.requiresWritePermission])).toEqual([
      ["read-only", "plan", false],
      ["workspace-write", "accept_edits", true],
      ["agent", "auto", true],
      ["agent-full-access", "bypass", true],
      ["default", "default", false],
      ["plan", "plan", false],
    ]);

    // When explicit modes are present, `collaboration_mode` stays discoverable in extraConfigOptions too
    const extra = extractExtraConfigOptionsFromAcp(codexConfigOptions, { hasExplicitModes: true });
    expect(extra.map((o) => o.id)).toEqual(["collaboration_mode"]);
    expect(extra[0]?.options.map((o) => o.value)).toEqual(["default", "plan"]);

    // When `collaboration_mode` is the SOLE mode source (no explicit modes & no primary `mode` option),
    // it is not duplicated in extraConfigOptions
    const extraWithoutExplicit = extractExtraConfigOptionsFromAcp(codexConfigOptions);
    expect(extraWithoutExplicit).toEqual([]);
  });

  it("mapDecisionToAcpOption fails closed (returns null) when decision is reject and no reject_* option exists", () => {
    expect(
      mapDecisionToAcpOption("reject", [
        { optionId: "allow_1", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_2", name: "Allow always", kind: "allow_always" },
      ]),
    ).toBeNull();
    expect(mapDecisionToAcpOption("reject", [])).toBeNull();
    expect(
      mapDecisionToAcpOption("reject", [
        { optionId: "allow_1", name: "Allow once", kind: "allow_once" },
        { optionId: "deny_1", name: "Reject once", kind: "reject_once" },
      ]),
    ).toBe("deny_1");
    expect(
      mapDecisionToAcpOption("reject", [
        { optionId: "allow_1", name: "Allow once", kind: "allow_once" },
        { optionId: "deny_all", name: "Reject always", kind: "reject_always" },
      ]),
    ).toBe("deny_all");
  });

  it.each(FOUR_CLI_PROVIDERS)(
    "forwards toolCall.locations and returns cancelled outcome on reject without reject_* option (%s)",
    async (providerId) => {
      const dir = makeTempDir(`nous-acp-reject-loc-${providerId}-`);
      const req = createRequire(import.meta.url);
      const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
      const agentScript = join(dir, "mock-agent.mjs");

      writeFileSync(
        agentScript,
        `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: ${JSON.stringify(providerId)}, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: ${JSON.stringify(providerId)}, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_perm_1",
  }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const permRes = await ctx.client.request(acp.methods.client.session.requestPermission, {
      sessionId: ctx.params.sessionId,
      toolCall: {
        toolCallId: "tc_loc_1",
        title: "Edit protected file",
        kind: "edit",
        rawInput: {},
        locations: [{ path: "/ro/protected.ts", line: 42 }],
      },
      // Adversarial allow-only options array (no reject_once / reject_always)
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      ],
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ outcome: permRes.outcome }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
        "utf-8",
      );

      const adapter = new AcpProviderAdapter({
        id: providerId,
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      });

      const seenPrompts: AcpApprovalPrompt[] = [];
      try {
        const res = await adapter.runTurn({
          cwd: dir,
          prompt: "test permission",
          permissionLevel: "L1",
          onEvent: () => undefined,
          onApprovalRequest: async (prompt) => {
            seenPrompts.push(prompt);
            return "reject";
          },
        });
        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]?.locations).toEqual([{ path: "/ro/protected.ts", line: 42 }]);
        const parsed = JSON.parse(res.finalText) as { outcome: { outcome: string; optionId?: string } };
        expect(parsed.outcome).toEqual({ outcome: "cancelled" });
      } finally {
        await adapter.dispose();
      }
    },
  );

  it.each([
    {
      providerId: "claude-acp",
      initialMode: "bypassPermissions",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "bypassPermissions", name: "Bypass Permissions" },
      ],
      expectedDowngradedMode: "plan",
    },
    {
      providerId: "codex-acp",
      initialMode: "agent",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
      expectedDowngradedMode: "read-only",
    },
    {
      providerId: "codex-acp",
      initialMode: "agent-full-access",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
      expectedDowngradedMode: "read-only",
    },
    {
      providerId: "agy-acp",
      initialMode: "auto",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "auto", name: "Auto" },
      ],
      expectedDowngradedMode: "plan",
    },
    {
      providerId: "pi-acp",
      initialMode: "bypass",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "bypass", name: "Bypass" },
      ],
      expectedDowngradedMode: "default",
    },
  ])(
    "L0 proactively downgrades initial write-capable mode ($providerId: $initialMode -> $expectedDowngradedMode) before session/prompt and blocks setSessionConfigOption write modes",
    async ({ providerId, initialMode, availableModes, expectedDowngradedMode }) => {
      const dir = makeTempDir(`nous-acp-l0-downgrade-${providerId}-`);
      const req = createRequire(import.meta.url);
      const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
      const agentScript = join(dir, "mock-l0-agent.mjs");

      writeFileSync(
        agentScript,
        `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let currentMode = ${JSON.stringify(initialMode)};
let collabMode = "default";
let customMode = "plan";
let fast = "off";
const events = [];

const makeConfigOptions = () => [
  {
    id: "collaboration_mode",
    name: "Collaboration Mode",
    category: "mode",
    type: "select",
    currentValue: collabMode,
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
  {
    id: "custom_mode_opt",
    name: "Custom Mode",
    category: "mode",
    type: "select",
    currentValue: customMode,
    options: [
      { value: "plan", name: "Plan" },
      { value: "workspace-write", name: "Workspace Write" },
    ],
  },
  {
    id: "fast",
    name: "Fast Mode",
    type: "select",
    currentValue: fast,
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  },
];

await acp
  .agent({ name: ${JSON.stringify(providerId)}, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: ${JSON.stringify(providerId)}, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_l0_1",
    modes: {
      currentModeId: currentMode,
      availableModes: ${JSON.stringify(availableModes)},
    },
    configOptions: makeConfigOptions(),
  }))
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    events.push({ rpc: "setMode", modeId: ctx.params.modeId });
    const allowedIds = ${JSON.stringify(availableModes.map((m) => m.id))};
    if (!allowedIds.includes(ctx.params.modeId)) {
      throw new Error("Unknown modeId: " + ctx.params.modeId);
    }
    currentMode = ctx.params.modeId;
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    events.push({ rpc: "setConfigOption", configId: ctx.params.configId, value: ctx.params.value });
    if (ctx.params.configId === "collaboration_mode") collabMode = ctx.params.value;
    if (ctx.params.configId === "custom_mode_opt") customMode = ctx.params.value;
    if (ctx.params.configId === "fast") fast = ctx.params.value;
    return { configOptions: makeConfigOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    events.push({ rpc: "prompt", modeAtPrompt: currentMode });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ currentMode, collabMode, events }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
        "utf-8",
      );

      const adapter = new AcpProviderAdapter({
        id: providerId,
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      });

      try {
        const res = await adapter.runTurn({
          cwd: dir,
          prompt: "Inspect codebase read-only",
          permissionLevel: "L0",
          onEvent: () => undefined,
        });
        const parsed = JSON.parse(res.finalText) as {
          currentMode: string;
          events: Array<{ rpc: string; modeId?: string; modeAtPrompt?: string }>;
        };
        expect(parsed.currentMode).toBe(expectedDowngradedMode);
        const promptEvent = parsed.events.find((e) => e.rpc === "prompt");
        expect(promptEvent?.modeAtPrompt).toBe(expectedDowngradedMode);

        // setSessionConfigOption blocks write-capable mode switches on L0 across mode, permission_mode, collaboration_mode, and category==="mode"
        for (const [configId, value] of [
          ["mode", "agent-full-access"],
          ["permission_mode", "bypassPermissions"],
          ["collaboration_mode", "workspace-write"],
          ["custom_mode_opt", "workspace-write"],
        ] as const) {
          const blocked = await adapter.setSessionConfigOption({
            nativeSessionRef: res.sessionId,
            configId,
            value,
            permissionLevel: "L0",
          });
          expect(blocked.applied).toBe(false);
          expect(blocked.reason).toBe("l0_write_mode_forbidden");
        }

        // Safe non-mode option and safe plan mode toggle are still permitted
        const safeFast = await adapter.setSessionConfigOption({
          nativeSessionRef: res.sessionId,
          configId: "fast",
          value: "on",
          permissionLevel: "L0",
        });
        expect(safeFast.applied).toBe(true);

        const safePlan = await adapter.setSessionMode({
          nativeSessionRef: res.sessionId,
          modeId: "plan",
          permissionLevel: "L0",
        });
        expect(safePlan.applied).toBe(true);
      } finally {
        await adapter.dispose();
      }
    },
  );

  it.each([
    { providerId: "claude-acp", initialMode: "bypassPermissions" },
    { providerId: "codex-acp", initialMode: "agent-full-access" },
  ])(
    "L0 fails closed without sending session/prompt when provider starts in bypass mode ($providerId: $initialMode) and rejects downgrade",
    async ({ providerId, initialMode }) => {
      const dir = makeTempDir(`nous-acp-l0-failclosed-${providerId}-`);
      const req = createRequire(import.meta.url);
      const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
      const agentScript = join(dir, "mock-refuse-downgrade.mjs");
      const promptFlagFile = join(dir, "prompt-was-called.txt");

      writeFileSync(
        agentScript,
        `
import * as acp from ${JSON.stringify(sdkUrl)};
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: ${JSON.stringify(providerId)}, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: ${JSON.stringify(providerId)}, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_bypass_stuck",
    modes: {
      currentModeId: ${JSON.stringify(initialMode)},
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "plan", name: "Plan" },
        { id: ${JSON.stringify(initialMode)}, name: "Full access" },
      ],
    },
  }))
  .onRequest(acp.methods.agent.session.setMode, async () => {
    throw new Error("Mode switching disabled");
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async () => {
    throw new Error("Config switching disabled");
  })
  .onRequest(acp.methods.agent.session.prompt, async () => {
    writeFileSync(${JSON.stringify(promptFlagFile)}, "CALLED", "utf-8");
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
        "utf-8",
      );

      const adapter = new AcpProviderAdapter({
        id: providerId,
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      });

      try {
        let caught: unknown;
        try {
          await adapter.runTurn({
            cwd: dir,
            prompt: "Should never reach prompt",
            permissionLevel: "L0",
            onEvent: () => undefined,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AcpTurnError);
        const turnErr = caught as AcpTurnError;
        expect(turnErr.message).toContain("L0_BYPASS_MODE_DOWNGRADE_FAILED");
        expect(turnErr.classified.errorClass).toBe("policy_blocked");
        expect(turnErr.classified.retryableForFailover).toBe(false);
        // Verify session/prompt was NEVER dispatched
        let promptCalled = false;
        try {
          const { existsSync } = await import("node:fs");
          promptCalled = existsSync(promptFlagFile);
        } catch {
          promptCalled = false;
        }
        expect(promptCalled).toBe(false);
      } finally {
        await adapter.dispose();
      }
    },
  );

  it("populates sandboxAllowWriteDirs and sandboxAllowReadDirs across all 4 CLI launchers including ~/.claude.json for claude-acp", () => {
    const fakeProfile = join(tmpdir(), "nous-launch-profile");
    const agyCfg = buildAgyAcpLaunchConfig({
      executable: "agy",
      geminiDir: join(fakeProfile, "providers", "gemini"),
      additionalReadDirs: [join(fakeProfile, "extra-docs")],
    });
    expect(agyCfg.sandboxAllowWriteDirs).toContain(resolve(join(fakeProfile, "providers", "gemini")));
    expect(agyCfg.sandboxAllowReadDirs).toContain(resolve(join(fakeProfile, "providers", "gemini")));
    expect(agyCfg.sandboxAllowReadDirs).toContain(resolve(join(fakeProfile, "extra-docs")));

    const claudeCfg = buildClaudeAcpLaunchConfig({
      executable: "claude-agent-acp",
      extraEnv: { CLAUDE_CONFIG_DIR: join(fakeProfile, "providers", "claude") },
    });
    expect(claudeCfg.sandboxAllowWriteDirs).toContain(resolve(join(fakeProfile, "providers", "claude")));
    expect(claudeCfg.sandboxAllowWriteDirs).toContain(resolve(homedir(), ".claude.json"));
    expect(claudeCfg.sandboxAllowReadDirs).toContain(resolve(join(fakeProfile, "providers", "claude")));
    expect(claudeCfg.sandboxAllowReadDirs).toContain(resolve(homedir(), ".claude.json"));

    const codexCfg = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      extraEnv: { CODEX_HOME: join(fakeProfile, "providers", "codex") },
    });
    expect(codexCfg.sandboxAllowWriteDirs).toEqual([resolve(join(fakeProfile, "providers", "codex"))]);
    expect(codexCfg.sandboxAllowReadDirs).toEqual([resolve(join(fakeProfile, "providers", "codex"))]);

    const piCfg = buildPiAcpLaunchConfig({
      executable: "nous-pi-acp",
      piAgentDir: join(fakeProfile, "providers", "pi"),
    });
    expect(piCfg.sandboxAllowWriteDirs).toEqual([resolve(join(fakeProfile, "providers", "pi"))]);
    expect(piCfg.sandboxAllowReadDirs).toEqual([resolve(join(fakeProfile, "providers", "pi"))]);

    // Custom profile provider normalization also preserves claude ~/.claude.json & codex CODEX_HOME
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "claude-acp",
          command: "claude-agent-acp",
          args: [],
          allowlistEnvKeys: [],
          extraEnv: { CLAUDE_CONFIG_DIR: join(fakeProfile, "providers", "claude") },
        },
        {
          id: "codex-acp",
          command: "codex-acp",
          args: [],
          allowlistEnvKeys: [],
          extraEnv: { CODEX_HOME: join(fakeProfile, "providers", "codex") },
        },
      ],
    });
    const customClaude = discovered.find((p) => p.id === "claude-acp");
    expect(customClaude?.sandboxAllowReadDirs).toContain(resolve(homedir(), ".claude.json"));
    expect(customClaude?.sandboxAllowWriteDirs).toContain(resolve(homedir(), ".claude.json"));
    const customCodex = discovered.find((p) => p.id === "codex-acp");
    expect(customCodex?.sandboxAllowReadDirs).toContain(resolve(join(fakeProfile, "providers", "codex")));
    expect(customCodex?.cliNonBypassArgs).toEqual([...CODEX_USER_APPROVALS_REVIEWER_ARGS]);
  });

  it("injects -c approvals_reviewer=\"user\" for Codex non-bypass/suppressCliBypass launches while respecting explicit overrides and pure bypass", () => {
    const codexCfg = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      acpPermissionPolicy: "bypass",
    });
    expect(codexCfg.cliNonBypassArgs).toEqual(["-c", 'approvals_reviewer="user"']);

    // Non-bypass & suppressCliBypass launches MUST include -c approvals_reviewer="user"
    expect(resolveEffectiveSpawnArgs(codexCfg, "L0", "bypass")).toEqual([
      "-c",
      'approvals_reviewer="user"',
    ]);
    expect(resolveEffectiveSpawnArgs(codexCfg, "L1", "auto_l1")).toEqual([
      "-c",
      'approvals_reviewer="user"',
    ]);
    expect(resolveEffectiveSpawnArgs(codexCfg, "L1", "strict_ask")).toEqual([
      "-c",
      'approvals_reviewer="user"',
    ]);
    expect(
      resolveEffectiveSpawnArgs(codexCfg, "L1", "bypass", undefined, { suppressCliBypass: true }),
    ).toEqual(["-c", 'approvals_reviewer="user"']);

    // Pure bypass (L1/L2 + bypass + suppressCliBypass=false) does NOT force approvals_reviewer
    expect(resolveEffectiveSpawnArgs(codexCfg, "L1", "bypass")).toEqual([]);
    expect(resolveEffectiveSpawnArgs(codexCfg, "L2", "bypass")).toEqual([]);

    // Explicit approvals_reviewer override in args is respected without duplication
    const explicitCfg = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      extraArgs: ["-c", 'approvals_reviewer="guardian"'],
    });
    expect(explicitCfg.cliNonBypassArgs).toBeUndefined();
    expect(resolveEffectiveSpawnArgs(explicitCfg, "L1", "auto_l1")).toEqual([
      "-c",
      'approvals_reviewer="guardian"',
    ]);
    expect(hasCodexApprovalsReviewerOverride(["--config", "approvals_reviewer=user"])).toBe(true);
    expect(hasCodexApprovalsReviewerOverride(["-c=approvals_reviewer=user"])).toBe(true);
    expect(hasCodexApprovalsReviewerOverride(["--model", "gpt-5.4"])).toBe(false);

    // normalizeCustomProvider also injects cliNonBypassArgs for custom Codex entries unless explicitly overridden
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "codex-acp",
          command: "/usr/local/bin/codex-acp",
          args: ["--model", "gpt-5.4"],
          allowlistEnvKeys: [],
        },
        {
          id: "codex-explicit",
          command: "/usr/local/bin/codex-acp",
          args: ["--config=approvals_reviewer=user"],
          allowlistEnvKeys: [],
        },
      ],
    });
    expect(
      resolveEffectiveSpawnArgs(discovered.find((p) => p.id === "codex-acp")!, "L1", "bypass", undefined, {
        suppressCliBypass: true,
      }),
    ).toEqual(["--model", "gpt-5.4", "-c", 'approvals_reviewer="user"']);
    expect(discovered.find((p) => p.id === "codex-explicit")!.cliNonBypassArgs).toBeUndefined();
  });

  it.each([
    {
      label: "codex-acp agent -> read-only under L1 + suppressCliBypass (ignoring collaboration_mode default)",
      providerId: "codex-acp",
      initialMode: "agent",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
      policy: "bypass" as const,
      suppressCliBypass: true,
      expectedMode: "read-only",
    },
    {
      label: "codex-acp agent -> read-only under L1 + auto_l1",
      providerId: "codex-acp",
      initialMode: "agent",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
      policy: "auto_l1" as const,
      suppressCliBypass: false,
      expectedMode: "read-only",
    },
    {
      label: "codex-acp workspace-write -> read-only under L1 + strict_ask",
      providerId: "codex-acp",
      initialMode: "workspace-write",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
        { id: "agent", name: "Auto review" },
        { id: "agent-full-access", name: "Full access" },
      ],
      policy: "strict_ask" as const,
      suppressCliBypass: false,
      expectedMode: "read-only",
    },
    {
      label: "claude-acp bypassPermissions -> default under L1 + suppressCliBypass",
      providerId: "claude-acp",
      initialMode: "bypassPermissions",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "bypassPermissions", name: "Bypass Permissions" },
      ],
      policy: "bypass" as const,
      suppressCliBypass: true,
      expectedMode: "default",
    },
    {
      label: "claude-acp acceptEdits -> default under L1 + auto_l1",
      providerId: "claude-acp",
      initialMode: "acceptEdits",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "bypassPermissions", name: "Bypass Permissions" },
      ],
      policy: "auto_l1" as const,
      suppressCliBypass: false,
      expectedMode: "default",
    },
    {
      label: "agy-acp auto -> default under L1 + suppressCliBypass",
      providerId: "agy-acp",
      initialMode: "auto",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "auto", name: "Auto" },
      ],
      policy: "bypass" as const,
      suppressCliBypass: true,
      expectedMode: "default",
    },
    {
      label: "pi-acp bypass -> default under L1 + suppressCliBypass",
      providerId: "pi-acp",
      initialMode: "bypass",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "bypass", name: "Bypass" },
      ],
      policy: "bypass" as const,
      suppressCliBypass: true,
      expectedMode: "default",
    },
  ])(
    "L1 Nous-enforced turn proactively downgrades self-approving initial mode before session/prompt: $label",
    async ({ providerId, initialMode, availableModes, policy, suppressCliBypass, expectedMode }) => {
      const dir = makeTempDir(`nous-acp-l1-downgrade-${providerId}-`);
      const req = createRequire(import.meta.url);
      const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
      const agentScript = join(dir, "mock-l1-agent.mjs");

      writeFileSync(
        agentScript,
        `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let currentMode = ${JSON.stringify(initialMode)};
let collabMode = "default";
const events = [];

await acp
  .agent({ name: ${JSON.stringify(providerId)}, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: ${JSON.stringify(providerId)}, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_l1_1",
    modes: {
      currentModeId: currentMode,
      availableModes: ${JSON.stringify(availableModes)},
    },
    configOptions: [
      {
        id: "collaboration_mode",
        name: "Collaboration Mode",
        category: "mode",
        type: "select",
        currentValue: collabMode,
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ],
  }))
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    events.push({ rpc: "setMode", modeId: ctx.params.modeId });
    currentMode = ctx.params.modeId;
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    events.push({ rpc: "setConfigOption", configId: ctx.params.configId, value: ctx.params.value });
    if (ctx.params.configId === "collaboration_mode") collabMode = ctx.params.value;
    return {
      configOptions: [
        {
          id: "collaboration_mode",
          name: "Collaboration Mode",
          category: "mode",
          type: "select",
          currentValue: collabMode,
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    events.push({ rpc: "prompt", modeAtPrompt: currentMode, collabAtPrompt: collabMode });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ currentMode, collabMode, events }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
        "utf-8",
      );

      const adapter = new AcpProviderAdapter({
        id: providerId,
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      });

      try {
        const res = await adapter.runTurn({
          cwd: dir,
          prompt: "Perform L1 check",
          permissionLevel: "L1",
          acpPermissionPolicy: policy,
          suppressCliBypass,
          // Also verify attempting to pass a self-approving modeId is blocked when suppressCliBypass is true
          ...(suppressCliBypass ? { modeId: initialMode } : {}),
          onEvent: () => undefined,
        });
        const parsed = JSON.parse(res.finalText) as {
          currentMode: string;
          events: Array<{ rpc: string; modeId?: string; modeAtPrompt?: string }>;
        };
        expect(parsed.currentMode).toBe(expectedMode);
        const promptEvt = parsed.events.find((e) => e.rpc === "prompt");
        expect(promptEvt?.modeAtPrompt).toBe(expectedMode);
      } finally {
        await adapter.dispose();
      }
    },
  );

  it.each([
    { providerId: "codex-acp", initialMode: "agent" },
    { providerId: "codex-acp", initialMode: "agent-full-access" },
    { providerId: "claude-acp", initialMode: "bypassPermissions" },
  ])(
    "L1 with suppressCliBypass=true fails closed without sending session/prompt when downgrading out of $providerId ($initialMode) fails (even if collaboration_mode exists)",
    async ({ providerId, initialMode }) => {
      const dir = makeTempDir(`nous-acp-l1-failclosed-${providerId}-`);
      const req = createRequire(import.meta.url);
      const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
      const agentScript = join(dir, "mock-refuse-l1-downgrade.mjs");
      const promptFlagFile = join(dir, "prompt-called.txt");

      writeFileSync(
        agentScript,
        `
import * as acp from ${JSON.stringify(sdkUrl)};
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: ${JSON.stringify(providerId)}, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: ${JSON.stringify(providerId)}, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_stuck_l1",
    modes: {
      currentModeId: ${JSON.stringify(initialMode)},
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: ${JSON.stringify(initialMode)}, name: "Auto review" },
      ],
    },
    configOptions: [
      {
        id: "collaboration_mode",
        name: "Collaboration Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ],
  }))
  .onRequest(acp.methods.agent.session.setMode, async () => {
    throw new Error("setMode rejected by CLI");
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async () => ({
    configOptions: [],
  }))
  .onRequest(acp.methods.agent.session.prompt, async () => {
    writeFileSync(${JSON.stringify(promptFlagFile)}, "CALLED", "utf-8");
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
        "utf-8",
      );

      const adapter = new AcpProviderAdapter({
        id: providerId,
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      });

      try {
        let caught: unknown;
        try {
          await adapter.runTurn({
            cwd: dir,
            prompt: "Should fail closed before prompt",
            permissionLevel: "L1",
            acpPermissionPolicy: "bypass",
            suppressCliBypass: true,
            onEvent: () => undefined,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AcpTurnError);
        const turnErr = caught as AcpTurnError;
        expect(turnErr.message).toContain("BYPASS_MODE_DOWNGRADE_FAILED");
        expect(turnErr.classified.errorClass).toBe("policy_blocked");
        expect(turnErr.classified.retryableForFailover).toBe(false);
        const { existsSync } = await import("node:fs");
        expect(existsSync(promptFlagFile)).toBe(false);
      } finally {
        await adapter.dispose();
      }
    },
  );

  it("enrichSandboxSpecForCwd includes resolved cwd and provider read carve-outs without mutating input", () => {
    const botCwd = join(tmpdir(), "nous-profiles", "work", "bots", "bot-1");
    const providerDir = join(tmpdir(), "nous-profiles", "work", "providers", "codex");
    const input: {
      allowWriteDirs: string[];
      allowedDomains: string[];
      allowReadDirs?: string[];
    } = {
      allowWriteDirs: [botCwd],
      allowedDomains: ["api.openai.com"],
    };
    const enriched = enrichSandboxSpecForCwd(input, botCwd, [providerDir]);
    expect(enriched).toBeDefined();
    expect(enriched?.cwd).toBe(resolve(botCwd));
    expect(enriched?.allowReadDirs).toContain(resolve(botCwd));
    expect(enriched?.allowReadDirs).toContain(resolve(providerDir));
    expect(enriched?.allowedDomains).toEqual(["api.openai.com"]);
    expect(input.allowReadDirs).toBeUndefined();
    expect(enrichSandboxSpecForCwd(null, botCwd, [providerDir])).toBeNull();
  });

  it("sets AGY sandbox IPC options, extracts --gemini-dir from custom agy args, and derives parentProxy from sanitized cleanEnv", () => {
    const fakeProfile = join(tmpdir(), "nous-agy-sandbox-profile");
    const customGeminiDir = join(fakeProfile, "providers", "gemini-custom");

    // 1. buildAgyAcpLaunchConfig enables loopback binding, Unix sockets, and Keychain/TLS Mach lookups
    const agyCfg = buildAgyAcpLaunchConfig({
      executable: "agy",
      extraArgs: ["--gemini-dir", customGeminiDir],
    });
    expect(agyCfg.sandboxAllowWriteDirs).toContain(resolve(customGeminiDir));
    expect(agyCfg.sandboxAllowWriteDirs).toContain(resolve(homedir(), ".antigravity"));
    expect(agyCfg.sandboxAllowReadDirs).toContain(resolve(customGeminiDir));
    expect(agyCfg.sandboxAllowReadDirs).toContain(resolve(homedir(), ".antigravity"));
    expect(agyCfg.sandboxAllowLocalBinding).toBe(true);
    expect(agyCfg.sandboxAllowAllUnixSockets).toBe(true);
    expect(agyCfg.sandboxAllowMachLookup).toEqual([...DEFAULT_AGY_SANDBOX_MACH_LOOKUP]);

    // 2. normalizeCustomProvider extracts --gemini-dir from raw args (both `--gemini-dir <dir>` and `--gemini-dir=<dir>`)
    //    and enables AGY IPC options while exposing getters on AcpProviderAdapter
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "agy-acp",
          command: "agy",
          args: ["acp", "--gemini-dir", customGeminiDir],
          allowlistEnvKeys: [],
        },
        {
          id: "agy-eq",
          command: "/usr/local/bin/agy",
          args: ["acp", `--gemini-dir=${customGeminiDir}`],
          allowlistEnvKeys: [],
        },
      ],
    });
    const customAgy = discovered.find((p) => p.id === "agy-acp")!;
    expect(customAgy.sandboxAllowWriteDirs).toContain(resolve(customGeminiDir));
    expect(customAgy.sandboxAllowWriteDirs).toContain(resolve(homedir(), ".antigravity"));
    expect(customAgy.sandboxAllowReadDirs).toContain(resolve(customGeminiDir));
    expect(customAgy.sandboxAllowReadDirs).toContain(resolve(homedir(), ".antigravity"));
    expect(customAgy.sandboxAllowLocalBinding).toBe(true);
    expect(customAgy.sandboxAllowAllUnixSockets).toBe(true);
    expect(customAgy.sandboxAllowMachLookup).toEqual([...DEFAULT_AGY_SANDBOX_MACH_LOOKUP]);

    const customAgyEq = discovered.find((p) => p.id === "agy-eq")!;
    expect(customAgyEq.sandboxAllowWriteDirs).toContain(resolve(customGeminiDir));
    expect(customAgyEq.sandboxAllowReadDirs).toContain(resolve(customGeminiDir));

    const adapter = new AcpProviderAdapter(customAgy);
    expect(adapter.sandboxAllowLocalBinding).toBe(true);
    expect(adapter.sandboxAllowAllUnixSockets).toBe(true);
    expect(adapter.sandboxAllowMachLookup).toEqual([...DEFAULT_AGY_SANDBOX_MACH_LOOKUP]);

    // 3. enrichSandboxSpecForCwd derives parentProxy from cleanEnv when not explicitly configured
    const botCwd = join(fakeProfile, "bots", "bot-1");
    const enrichedWithProxy = enrichSandboxSpecForCwd(
      { allowWriteDirs: [botCwd], allowedDomains: ["api.openai.com"] },
      botCwd,
      [customGeminiDir],
      {
        HTTP_PROXY: "http://upstream.proxy.example:8080",
        https_proxy: "http://upstream.proxy.example:8443",
        NO_PROXY: "localhost,127.0.0.1",
      },
    );
    expect(enrichedWithProxy?.parentProxy).toEqual({
      http: "http://upstream.proxy.example:8080",
      https: "http://upstream.proxy.example:8443",
      noProxy: "localhost,127.0.0.1",
    });

    // Does not overwrite explicit parentProxy and ignores srt's own proxy token
    const explicitProxy = { http: "http://explicit.proxy.example:3128" };
    const enrichedExplicit = enrichSandboxSpecForCwd(
      { allowWriteDirs: [botCwd], parentProxy: explicitProxy },
      botCwd,
      [],
      { HTTP_PROXY: "http://other.proxy.example:8080" },
    );
    expect(enrichedExplicit?.parentProxy).toEqual(explicitProxy);

    const enrichedSelfSrt = enrichSandboxSpecForCwd(
      { allowWriteDirs: [botCwd] },
      botCwd,
      [],
      { HTTP_PROXY: "http://srt.token123@localhost:3128" },
    );
    expect(enrichedSelfSrt?.parentProxy).toBeUndefined();
  });

  it("enforces Codex approvals_reviewer=user via cliNonBypassEnv.CODEX_CONFIG across launchers, custom providers, resolveEffectiveSpawnEnv, and warm-pool isolation", async () => {
    // 1. Pure helper mergeCodexNonBypassConfigEnv preserves existing keys, respects explicit approvals_reviewer, and handles absent/invalid JSON
    expect(JSON.parse(mergeCodexNonBypassConfigEnv(undefined))).toEqual({
      approvals_reviewer: "user",
    });
    expect(JSON.parse(mergeCodexNonBypassConfigEnv("   "))).toEqual({
      approvals_reviewer: "user",
    });
    expect(JSON.parse(mergeCodexNonBypassConfigEnv("{invalid-json"))).toEqual({
      approvals_reviewer: "user",
    });
    expect(JSON.parse(mergeCodexNonBypassConfigEnv("[1,2,3]"))).toEqual({
      approvals_reviewer: "user",
    });
    expect(
      JSON.parse(mergeCodexNonBypassConfigEnv(JSON.stringify({ model_reasoning_effort: "high" }))),
    ).toEqual({
      model_reasoning_effort: "high",
      approvals_reviewer: "user",
    });
    expect(
      JSON.parse(
        mergeCodexNonBypassConfigEnv(
          JSON.stringify({ model_reasoning_effort: "high", approvals_reviewer: "guardian" }),
        ),
      ),
    ).toEqual({
      model_reasoning_effort: "high",
      approvals_reviewer: "guardian",
    });
    expect(hasCodexApprovalsReviewerInConfigEnv('{"approvals_reviewer":"user"}')).toBe(true);
    expect(hasCodexApprovalsReviewerInConfigEnv('{"model_reasoning_effort":"high"}')).toBe(false);
    expect(hasCodexApprovalsReviewerInConfigEnv("not-json")).toBe(false);

    // 2. buildCodexAcpLaunchConfig sets cliNonBypassEnv.CODEX_CONFIG and includes CODEX_CONFIG in allowlistEnvKeys
    const defaultCodex = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      acpPermissionPolicy: "bypass",
    });
    expect(defaultCodex.cliNonBypassEnv).toEqual({
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(defaultCodex.allowlistEnvKeys).toContain("CODEX_CONFIG");

    // Custom allowlistEnvKeys omitting CODEX_CONFIG still gets CODEX_CONFIG added when cliNonBypassEnv sets it
    const customAllowlistCodex = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      allowlistEnvKeys: ["OPENAI_API_KEY"],
      extraEnv: { CODEX_CONFIG: JSON.stringify({ model_reasoning_effort: "high" }) },
    });
    expect(customAllowlistCodex.allowlistEnvKeys).toContain("CODEX_CONFIG");
    expect(JSON.parse(customAllowlistCodex.cliNonBypassEnv?.CODEX_CONFIG ?? "{}")).toEqual({
      model_reasoning_effort: "high",
      approvals_reviewer: "user",
    });

    // Explicit user approvals_reviewer in extraEnv.CODEX_CONFIG is respected
    const explicitEnvCodex = buildCodexAcpLaunchConfig({
      executable: "codex-acp",
      extraEnv: {
        CODEX_CONFIG: JSON.stringify({
          model_reasoning_effort: "high",
          approvals_reviewer: "guardian",
        }),
      },
    });
    expect(explicitEnvCodex.cliNonBypassEnv).toBeUndefined();

    // 3. normalizeCustomProvider sets cliNonBypassEnv.CODEX_CONFIG + allowlistEnvKeys and preserves user keys / explicit overrides
    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "codex-acp",
          command: "/usr/local/bin/codex-acp",
          args: [],
          allowlistEnvKeys: ["OPENAI_API_KEY"],
          extraEnv: { CODEX_CONFIG: JSON.stringify({ model_reasoning_effort: "high" }) },
        },
        {
          id: "codex-explicit-env",
          command: "/usr/local/bin/codex-acp",
          args: [],
          allowlistEnvKeys: [],
          extraEnv: { CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "guardian" }) },
        },
      ],
    });
    const customCodex = discovered.find((p) => p.id === "codex-acp")!;
    expect(customCodex.allowlistEnvKeys).toContain("CODEX_CONFIG");
    expect(JSON.parse(customCodex.cliNonBypassEnv?.CODEX_CONFIG ?? "{}")).toEqual({
      model_reasoning_effort: "high",
      approvals_reviewer: "user",
    });
    const customExplicitCodex = discovered.find((p) => p.id === "codex-explicit-env")!;
    expect(customExplicitCodex.cliNonBypassEnv).toBeUndefined();

    // 4. resolveEffectiveSpawnEnv injects CODEX_CONFIG on L0, auto_l1, strict_ask, and bypass+suppressCliBypass,
    //    and omits it on pure L1/L2 + bypass without suppressCliBypass
    expect(resolveEffectiveSpawnEnv(defaultCodex, "L0", "bypass")).toEqual({
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(resolveEffectiveSpawnEnv(defaultCodex, "L1", "auto_l1")).toEqual({
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(resolveEffectiveSpawnEnv(defaultCodex, "L1", "strict_ask")).toEqual({
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(
      resolveEffectiveSpawnEnv(defaultCodex, "L1", "bypass", { suppressCliBypass: true }),
    ).toEqual({
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(resolveEffectiveSpawnEnv(defaultCodex, "L1", "bypass")).toEqual({});
    expect(resolveEffectiveSpawnEnv(defaultCodex, "L2", "bypass")).toEqual({});
    // User's original CODEX_CONFIG in extraEnv is preserved on pure bypass, merged on non-bypass
    expect(resolveEffectiveSpawnEnv(customAllowlistCodex, "L1", "bypass")).toEqual({
      CODEX_CONFIG: JSON.stringify({ model_reasoning_effort: "high" }),
    });
    expect(
      JSON.parse(
        resolveEffectiveSpawnEnv(customAllowlistCodex, "L1", "bypass", {
          suppressCliBypass: true,
        }).CODEX_CONFIG ?? "{}",
      ),
    ).toEqual({
      model_reasoning_effort: "high",
      approvals_reviewer: "user",
    });

    // 5. Warm pool isolates envFingerprint & live spawned child processes between bypass vs non-bypass cliNonBypassEnv
    const dir = makeTempDir("nous-acp-codex-env-pool-");
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "mock-codex-env-agent.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: "codex-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "codex-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_env_" + process.pid,
  }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            pid: process.pid,
            codexConfig: process.env.CODEX_CONFIG ?? null,
          }),
        },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const warmPool = new AcpWarmPool({ enabled: true, maxIdlePerProvider: 4, idleTtlMs: 60_000 });
    const adapterWithNonBypassEnv = new AcpProviderAdapter(
      {
        id: "codex-acp",
        command: process.execPath,
        args: [agentScript],
        allowlistEnvKeys: ["CODEX_CONFIG"],
        cliNonBypassEnv: { CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }) },
        acpPermissionPolicy: "bypass",
        initializeTimeoutMs: 10_000,
      },
      { warmPool },
    );
    const adapterWithoutNonBypassEnv = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [agentScript],
      allowlistEnvKeys: ["CODEX_CONFIG"],
      acpPermissionPolicy: "bypass",
      initializeTimeoutMs: 10_000,
    });

    try {
      // Fingerprint differs when cliNonBypassEnv differs under the exact same non-bypass mode
      const keyWithEnv = adapterWithNonBypassEnv.buildWarmPoolKey({
        cwd: dir,
        permissionLevel: "L1",
        acpPermissionPolicy: "auto_l1",
      });
      const keyWithoutEnv = adapterWithoutNonBypassEnv.buildWarmPoolKey({
        cwd: dir,
        permissionLevel: "L1",
        acpPermissionPolicy: "auto_l1",
      });
      expect(keyWithEnv.envFingerprint).not.toBe(keyWithoutEnv.envFingerprint);

      // Fingerprint separates pure bypass vs suppressCliBypass / L0
      const bypassKey = adapterWithNonBypassEnv.buildWarmPoolKey({
        cwd: dir,
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
      });
      const suppressedKey = adapterWithNonBypassEnv.buildWarmPoolKey({
        cwd: dir,
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        suppressCliBypass: true,
      });
      expect(bypassKey.envFingerprint).not.toBe(suppressedKey.envFingerprint);

      // Prewarm both pure bypass and suppressed non-bypass handles; verify warmPool hits receive exact expected CODEX_CONFIG
      expect(
        await adapterWithNonBypassEnv.prewarm({
          cwd: dir,
          permissionLevel: "L1",
          acpPermissionPolicy: "bypass",
        }),
      ).toBe(true);
      expect(
        await adapterWithNonBypassEnv.prewarm({
          cwd: dir,
          permissionLevel: "L1",
          acpPermissionPolicy: "bypass",
          suppressCliBypass: true,
        }),
      ).toBe(true);

      const bypassTurn = await adapterWithNonBypassEnv.runTurn({
        cwd: dir,
        prompt: "check env bypass",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        onEvent: () => undefined,
      });
      const suppressedTurn = await adapterWithNonBypassEnv.runTurn({
        cwd: dir,
        prompt: "check env suppressed",
        permissionLevel: "L1",
        acpPermissionPolicy: "bypass",
        suppressCliBypass: true,
        onEvent: () => undefined,
      });

      const bypassPayload = JSON.parse(bypassTurn.finalText) as {
        pid: number;
        codexConfig: string | null;
      };
      const suppressedPayload = JSON.parse(suppressedTurn.finalText) as {
        pid: number;
        codexConfig: string | null;
      };
      expect(bypassPayload.codexConfig).toBeNull();
      expect(suppressedPayload.codexConfig).toBe(JSON.stringify({ approvals_reviewer: "user" }));
      expect(bypassPayload.pid).not.toBe(suppressedPayload.pid);
      expect(warmPool.getStats().hits).toBeGreaterThanOrEqual(2);
    } finally {
      await adapterWithNonBypassEnv.dispose();
      await adapterWithoutNonBypassEnv.dispose();
      await warmPool.dispose();
    }
  });
});
