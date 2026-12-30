import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpProviderAdapter,
  AcpTurnError,
  buildAgyAcpLaunchConfig,
  buildClaudeAcpLaunchConfig,
  buildCodexAcpLaunchConfig,
  buildPiAcpLaunchConfig,
  discoverInstalledAcpProviders,
  extractExtraConfigOptionsFromAcp,
  extractModesFromAcp,
  mapDecisionToAcpOption,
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
  });
});
