import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent, ProviderNativeCapabilitiesSnapshot } from "@nous/protocol";
import {
  AcpProviderAdapter,
  assemblePromptTextBlocks,
  extractAvailableCommandsFromAcp,
  extractAvailableEffortsFromAcp,
  extractAvailableModelsFromAcp,
  extractExtraConfigOptionsFromAcp,
  extractModesFromAcp,
  extractSupportsEffortFromAcp,
} from "./index.js";

describe("@nous/provider-acp native slash commands, AGY systemPrompt, modes, and extra configOptions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("enforces the Two-Block Slash Protection Invariant across Turn 1, resumed context updates, and ephemeralContext", () => {
    // Turn 1 slash with systemPrompt + ephemeralContext -> block 0 is strictly `/compact`
    const turn1Slash = assemblePromptTextBlocks({
      prompt: "  /compact",
      systemPrompt: "You are helpful.",
      ephemeralContext: "<parent_snapshot>hello</parent_snapshot>",
      injectSystemPrompt: true,
      injectSystemContextUpdate: false,
    });
    expect(turn1Slash).toHaveLength(2);
    expect(turn1Slash[0]).toBe("/compact");
    expect(turn1Slash[1]).toContain("<system_instructions>");
    expect(turn1Slash[1]).toContain("<parent_snapshot>");

    // Resumed slash with systemContextUpdate -> block 0 is strictly `/goal ship PR 1`
    const resumedSlash = assemblePromptTextBlocks({
      prompt: "/goal ship PR 1",
      systemContextUpdate: "Workstream brief updated",
      injectSystemPrompt: false,
      injectSystemContextUpdate: true,
    });
    expect(resumedSlash).toHaveLength(2);
    expect(resumedSlash[0]).toBe("/goal ship PR 1");
    expect(resumedSlash[1]).toContain("[SYSTEM_CONTEXT_UPDATE]");

    // Normal non-slash prompt preserves single-block prepending verbatim
    const normalTurn = assemblePromptTextBlocks({
      prompt: "Explain this diff",
      systemPrompt: "You are helpful.",
      ephemeralContext: "<ctx>snap</ctx>",
      injectSystemPrompt: true,
      injectSystemContextUpdate: false,
    });
    expect(normalTurn).toHaveLength(1);
    expect(normalTurn[0]).toContain("<system_instructions>\nYou are helpful.\n</system_instructions>");
    expect(normalTurn[0]).toContain("<ctx>snap</ctx>\n\nExplain this diff");
  });

  it("extracts commands, modes, and extraConfigOptions from raw ACP payloads", () => {
    const commands = extractAvailableCommandsFromAcp([
      { name: "compact", description: "Compact conversation" },
      { name: "plan", description: "Enter plan mode" },
      { name: "goal", description: "Run autonomous goal", input: { hint: "<objective>" } },
      { name: "usage", description: "Show usage" },
      { name: "$custom-skill", description: "Custom Codex skill" },
      { name: "clear", description: "Clear session" },
      { name: "logout", description: "Log out" },
    ]);
    expect(commands.find((c) => c.name === "compact")?.tier).toBe("workflow");
    expect(commands.find((c) => c.name === "plan")?.action).toBe("mode_toggle");
    expect(commands.find((c) => c.name === "goal")?.inputHint).toBe("<objective>");
    expect(commands.find((c) => c.name === "usage")?.semanticTags).toEqual(["quota"]);
    expect(commands.find((c) => c.name === "$custom-skill")?.tier).toBe("skill");
    expect(commands.find((c) => c.name === "clear")?.remapTarget).toBe("/new");
    expect(commands.find((c) => c.name === "logout")?.action).toBe("blocked");

    const extractedModes = extractModesFromAcp({
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
          { id: "accept-edits", name: "Accept Edits" },
        ],
      },
    });
    expect(extractedModes.currentModeId).toBe("default");
    expect(extractedModes.availableModes.map((m) => [m.id, m.semantic, m.requiresWritePermission])).toEqual([
      ["default", "default", false],
      ["plan", "plan", false],
      ["accept-edits", "accept_edits", true],
    ]);

    const extra = extractExtraConfigOptionsFromAcp([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-opus-4-6",
        options: [{ value: "claude-opus-4-6", name: "Opus" }],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
      {
        id: "fast",
        name: "Fast Mode",
        type: "select",
        currentValue: "off",
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ]);
    expect(extra).toHaveLength(1);
    expect(extra[0]).toMatchObject({ id: "fast", currentValue: "off" });
  });

  it("supports AGY _meta.antigravity.systemPrompt, pre-turn available_commands_update, session/set_mode, extra configOptions, and Two-Block slash protection end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-native-agy-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "agy-native-mock.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let receivedAgyMetaSystemPrompt = null;
let currentMode = "default";
let currentFast = "off";
let currentEffort = "medium";
const recordedPrompts = [];

const makeConfigOptions = () => [
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
  {
    id: "fast",
    name: "Fast Mode",
    type: "select",
    currentValue: currentFast,
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  },
];

await acp
  .agent({ name: "agy-native-mock", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
    agentInfo: { name: "agy-native-mock", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    receivedAgyMetaSystemPrompt = ctx.params?._meta?.antigravity?.systemPrompt?.append ?? null;
    // Emit available_commands_update right after session/new BEFORE any turn is active!
    setImmediate(() => {
      void ctx.client.notify(acp.methods.client.session.update, {
        sessionId: "agy_sess_1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "plan", description: "Switch to plan mode" },
            { name: "goal", description: "Goal loop", input: { hint: "<objective>" } },
            { name: "usage", description: "Quota usage" },
            { name: "logout", description: "Sign out" },
          ],
        },
      });
    });
    return {
      sessionId: "agy_sess_1",
      modes: {
        currentModeId: currentMode,
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
          { id: "accept-edits", name: "Accept Edits" },
        ],
      },
      configOptions: makeConfigOptions(),
    };
  })
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    currentMode = ctx.params.modeId;
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: currentMode },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === "fast") currentFast = ctx.params.value;
    if (ctx.params.configId === "effort") currentEffort = ctx.params.value;
    return { configOptions: makeConfigOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const blocks = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : ""));
    recordedPrompts.push(blocks);
    const reply = JSON.stringify({
      receivedAgyMetaSystemPrompt,
      currentMode,
      currentFast,
      currentEffort,
      blocks,
    });
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    const listenerSnapshots: ProviderNativeCapabilitiesSnapshot[] = [];
    adapter.setNativeMetaListener(({ snapshot }) => {
      listenerSnapshots.push(snapshot);
    });

    try {
      const turn1Events: CanonicalTurnEvent[] = [];
      const res1 = await adapter.runTurn({
        cwd: dir,
        prompt: "/compact",
        systemPrompt: "AGY_NATIVE_SYSTEM_PROMPT",
        effort: "max",
        onEvent: (ev) => turn1Events.push(ev),
      });

      const parsed1 = JSON.parse(res1.finalText) as {
        receivedAgyMetaSystemPrompt: string | null;
        currentMode: string;
        currentFast: string;
        currentEffort: string;
        blocks: string[];
      };
      // AGY received systemPrompt via _meta.antigravity.systemPrompt.append, NOT prepended to prompt!
      expect(parsed1.receivedAgyMetaSystemPrompt).toBe("AGY_NATIVE_SYSTEM_PROMPT");
      expect(parsed1.currentEffort).toBe("max");
      expect(parsed1.blocks[0]).toBe("/compact");
      expect(parsed1.blocks).toHaveLength(1);

      // Verify pre-turn available_commands_update was captured and classified
      expect(
        listenerSnapshots.some(
          (s) =>
            s.supportsCompact &&
            s.availableCommands.some((c) => c.name === "compact" && c.tier === "workflow") &&
            s.availableCommands.some((c) => c.name === "logout" && c.action === "blocked"),
        ),
      ).toBe(true);
      expect(res1.nativeCapabilities?.availableModes.map((m) => m.id)).toEqual([
        "default",
        "plan",
        "accept-edits",
      ]);

      // Live mode switch via session/set_mode works, and L0 write mode is blocked
      const l0Blocked = await adapter.setSessionMode({
        nativeSessionRef: res1.sessionId,
        modeId: "accept-edits",
        permissionLevel: "L0",
      });
      expect(l0Blocked.applied).toBe(false);
      expect(l0Blocked.reason).toBe("l0_write_mode_forbidden");

      const planSwitch = await adapter.setSessionMode({
        nativeSessionRef: res1.sessionId,
        modeId: "plan",
        permissionLevel: "L1",
      });
      expect(planSwitch.applied).toBe(true);
      expect(planSwitch.currentModeId).toBe("plan");

      const fastSwitch = await adapter.setSessionConfigOption({
        nativeSessionRef: res1.sessionId,
        configId: "fast",
        value: "on",
      });
      expect(fastSwitch.applied).toBe(true);
      expect(fastSwitch.snapshot?.extraConfigOptions.find((o) => o.id === "fast")?.currentValue).toBe("on");

      // Turn 2 resumed slash command with systemContextUpdate + ephemeralContext keeps block 0 purely `/goal foo`
      const res2 = await adapter.runTurn({
        cwd: dir,
        nativeSessionRef: res1.sessionId,
        prompt: "/goal foo",
        systemContextUpdate: "Updated workstream brief",
        ephemeralContext: "<sidechat_parent>status</sidechat_parent>",
        onEvent: () => undefined,
      });
      const parsed2 = JSON.parse(res2.finalText) as {
        currentMode: string;
        currentFast: string;
        blocks: string[];
      };
      expect(parsed2.currentMode).toBe("plan");
      expect(parsed2.currentFast).toBe("on");
      expect(parsed2.blocks).toHaveLength(2);
      expect(parsed2.blocks[0]).toBe("/goal foo");
      expect(parsed2.blocks[1]).toContain("[SYSTEM_CONTEXT_UPDATE]");
      expect(parsed2.blocks[1]).toContain("<sidechat_parent>");
    } finally {
      await adapter.dispose();
    }
  });

  it("protects Turn 1 slash commands on non-native systemPrompt providers and falls back to setConfigOption for mode switching", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-fallback-mode-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "codex-fallback-mock.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let collabMode = "default";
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
];

await acp
  .agent({ name: "codex-fallback-mock", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "codex-fallback-mock", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "codex_sess_1",
    configOptions: makeConfigOptions(),
  }))
  .onRequest(acp.methods.agent.session.setMode, async () => {
    throw new Error("Method session/set_mode not supported");
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === "collaboration_mode") {
      collabMode = ctx.params.value;
    }
    return { configOptions: makeConfigOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const blocks = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : ""));
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ collabMode, blocks }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    try {
      const res1 = await adapter.runTurn({
        cwd: dir,
        prompt: "/compact",
        systemPrompt: "FALLBACK_SYSTEM_PROMPT",
        onEvent: () => undefined,
      });
      const parsed1 = JSON.parse(res1.finalText) as { collabMode: string; blocks: string[] };
      expect(parsed1.blocks).toHaveLength(2);
      expect(parsed1.blocks[0]).toBe("/compact");
      expect(parsed1.blocks[1]).toContain("<system_instructions>\nFALLBACK_SYSTEM_PROMPT\n</system_instructions>");

      // Mode extracted from `collaboration_mode` configOption
      expect(res1.nativeCapabilities?.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);

      // setSessionMode falls back to session/setConfigOption when session/set_mode throws
      const switched = await adapter.setSessionMode({
        nativeSessionRef: res1.sessionId,
        modeId: "plan",
        permissionLevel: "L1",
      });
      expect(switched.applied).toBe(true);
      expect(switched.currentModeId).toBe("plan");
    } finally {
      await adapter.dispose();
    }
  });

  it("probeNativeCapabilities captures commands/modes/configOptions with zero session/prompt calls and closes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-probe-ok-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const statsFile = join(dir, "probe-stats.json");
    const agentScript = join(dir, "probe-ok-agent.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

const statsFile = ${JSON.stringify(statsFile)};
const stats = { newCalls: 0, promptCalls: 0, closeCalls: 0 };
const save = () => writeFileSync(statsFile, JSON.stringify(stats), "utf-8");

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: "probe-ok-agent", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { close: {} },
    },
    agentInfo: { name: "probe-ok-agent", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    stats.newCalls += 1;
    save();
    setTimeout(() => {
      void ctx.client.notify(acp.methods.client.session.update, {
        sessionId: "probe_sess_1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "plan", description: "Enter plan mode" },
            { name: "code-review", description: "Review diff" },
          ],
        },
      });
    }, 30);
    return {
      sessionId: "probe_sess_1",
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      },
      configOptions: [
        {
          id: "fast",
          name: "Fast Mode",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.close, async () => {
    stats.closeCalls += 1;
    save();
    return {};
  })
  .onRequest(acp.methods.agent.session.prompt, async () => {
    stats.promptCalls += 1;
    save();
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "claude-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    try {
      const snap = await adapter.probeNativeCapabilities({ cwd: dir, waitForCommandsMs: 2_000 });
      expect(snap).not.toBeNull();
      expect(snap!.source).toBe("live");
      expect(snap!.supportsCompact).toBe(true);
      expect(snap!.availableCommands.map((c) => c.name)).toEqual(["compact", "plan", "code-review"]);
      expect(snap!.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);
      expect(snap!.extraConfigOptions.map((o) => o.id)).toEqual(["fast"]);
      // Isolated ephemeral probe NEVER inserts into warm pool
      expect(adapter.warmProcessCount).toBe(0);

      const stats = JSON.parse(readFileSync(statsFile, "utf-8")) as {
        newCalls: number;
        promptCalls: number;
        closeCalls: number;
      };
      expect(stats.newCalls).toBe(1);
      expect(stats.promptCalls).toBe(0);
      expect(stats.closeCalls).toBe(1);
    } finally {
      await adapter.dispose();
    }
  });

  it("probeNativeCapabilities returns null cleanly on unauthenticated/erroring or missing server without poisoning pool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-probe-err-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "probe-unauth-agent.mjs");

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
  .agent({ name: "probe-unauth-agent", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "probe-unauth-agent", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    throw new Error("401 Unauthorized: login required");
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const unauthAdapter = new AcpProviderAdapter({
      id: "codex-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });
    const missingAdapter = new AcpProviderAdapter({
      id: "missing-acp",
      command: join(dir, "definitely-missing-binary"),
      initializeTimeoutMs: 5_000,
    });

    try {
      expect(await unauthAdapter.probeNativeCapabilities({ cwd: dir })).toBeNull();
      expect(unauthAdapter.warmProcessCount).toBe(0);
      expect(unauthAdapter.getCachedNativeCapabilities()).toBeNull();

      expect(await missingAdapter.probeNativeCapabilities({ cwd: dir })).toBeNull();
      expect(missingAdapter.warmProcessCount).toBe(0);
    } finally {
      await unauthAdapter.dispose();
    }
  });

  it("extracts live availableModels and model-specific availableEfforts on session/new and session/set_config_option", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-live-model-efforts-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "agy-model-efforts-mock.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let currentModel = "gemini-3-pro";
let currentEffort = "high";

const makeConfigOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "gemini-3-pro", name: "Gemini 3 Pro" },
      { value: "gemini-3-flash", name: "Gemini 3 Flash" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options:
      currentModel === "gemini-3-flash"
        ? [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ]
        : [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra High" },
          ],
  },
];

await acp
  .agent({ name: "agy-model-efforts-mock", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "agy-model-efforts-mock", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess-agy-1",
    configOptions: makeConfigOptions(),
  }))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === "model") currentModel = ctx.params.value;
    if (ctx.params.configId === "thought_level") currentEffort = ctx.params.value;
    return { configOptions: makeConfigOptions() };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok:" + currentModel },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    try {
      const probed = await adapter.probeNativeCapabilities({ cwd: dir });
      expect(probed?.availableModels?.map((m) => m.id)).toEqual(["gemini-3-pro", "gemini-3-flash"]);
      expect(probed?.availableEfforts).toEqual(["low", "medium", "high", "xhigh"]);
      expect(probed?.supportsEffort).toBe(true);
      expect(probed?.availableModels?.find((m) => m.id === "gemini-3-pro")?.supportedEfforts).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      expect(probed?.availableModels?.find((m) => m.id === "gemini-3-flash")?.supportedEfforts).toEqual([
        "low",
        "medium",
        "high",
      ]);

      const turn = await adapter.runTurn({
        cwd: dir,
        prompt: "hello",
        onEvent: () => undefined,
      });
      expect(turn.nativeCapabilities?.availableEfforts).toEqual(["low", "medium", "high", "xhigh"]);

      // Switching model via setSessionConfigOption immediately refreshes that model's exact effort list!
      const switched = await adapter.setSessionConfigOption({
        nativeSessionRef: turn.sessionId,
        configId: "model",
        value: "gemini-3-flash",
      });
      expect(switched.applied).toBe(true);
      expect(switched.snapshot?.availableEfforts).toEqual(["low", "medium", "high"]);
    } finally {
      await adapter.dispose();
    }
  });

  it("extractAvailableEffortsFromAcp drops 'default', maps 'none'->'off', preserves 'max', detects supportsEffort:false, and probes heterogeneous per-model efforts within bounded budgets", async () => {
    // 1. Canonical normalization & sentinel filtering
    const normalized = extractAvailableEffortsFromAcp([
      {
        id: "thought_level",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "none", name: "None" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ]);
    expect(normalized).toEqual(["off", "low", "medium", "high", "max"]);
    expect(normalized).not.toContain("default");

    // 2. Absent thought_level option => supportsEffort: false (e.g. gemini-cli)
    const noEffortOpts = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: "gemini-2.5-pro",
        options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
      },
    ];
    expect(extractAvailableEffortsFromAcp(noEffortOpts)).toEqual([]);
    expect(extractSupportsEffortFromAcp(noEffortOpts)).toBe(false);
    expect(extractSupportsEffortFromAcp([])).toBeUndefined();

    // 3. Opportunistic _meta.jetbrains.air.reasoningEfforts extraction without spoofing initialize
    const airModels = extractAvailableModelsFromAcp([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-opus-4-6",
        options: [
          {
            value: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            _meta: {
              jetbrains: {
                air: { reasoningEfforts: { values: ["low", "medium", "high", "max", "default"] } },
              },
            },
          } as unknown as { value: string; name: string },
          {
            value: "claude-haiku-4-5",
            name: "Claude Haiku 4.5",
            _meta: { jetbrains: { air: { reasoningEfforts: { values: [] } } } },
          } as unknown as { value: string; name: string },
        ],
      },
    ]);
    expect(airModels[0]).toMatchObject({
      id: "claude-opus-4-6",
      supportedEfforts: ["low", "medium", "high", "max"],
      supportsEffort: true,
    });
    expect(airModels[1]).toMatchObject({
      id: "claude-haiku-4-5",
      supportedEfforts: [],
      supportsEffort: false,
    });

    // 4. End-to-end bounded per-model probe: Opus (with 'max' + 'default' sentinel), Haiku (no thought_level), and non-effort Gemini CLI
    const dir = mkdtempSync(join(tmpdir(), "nous-per-model-effort-probe-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;

    const claudeMock = join(dir, "mock-claude-heterogeneous.mjs");
    writeFileSync(
      claudeMock,
      `
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkUrl)};

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
let currentModel = "claude-sonnet-4-6";
const makeOpts = () => {
  const base = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
      ],
    },
  ];
  if (currentModel === "claude-haiku-4-5") {
    return base;
  }
  base.push({
    id: "thought_level",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "default",
    options:
      currentModel === "claude-opus-4-6"
        ? [
            { value: "default", name: "Default" },
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ]
        : [
            { value: "default", name: "Default" },
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
  });
  return base;
};

await acp
  .agent({ name: "claude-heterogeneous-mock", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { close: {} } },
    agentInfo: { name: "claude-heterogeneous-mock", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess-claude-probe",
    configOptions: makeOpts(),
  }))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId === "model") currentModel = ctx.params.value;
    return { configOptions: makeOpts() };
  })
  .onRequest(acp.methods.agent.session.close, async () => ({}))
  .connect(stream).closed;
`,
      "utf-8",
    );

    const geminiMock = join(dir, "mock-gemini-no-effort.mjs");
    writeFileSync(
      geminiMock,
      `
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkUrl)};

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await acp
  .agent({ name: "gemini-no-effort-mock", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { close: {} } },
    agentInfo: { name: "gemini-no-effort-mock", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess-gemini-probe",
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-2.5-pro",
        options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
      },
    ],
  }))
  .onRequest(acp.methods.agent.session.close, async () => ({}))
  .connect(stream).closed;
`,
      "utf-8",
    );

    const claudeAdapter = new AcpProviderAdapter({
      id: "claude-acp",
      command: process.execPath,
      args: [claudeMock],
      initializeTimeoutMs: 10_000,
    });
    const geminiAdapter = new AcpProviderAdapter({
      id: "gemini-cli",
      command: process.execPath,
      args: [geminiMock],
      initializeTimeoutMs: 10_000,
    });

    try {
      const claudeSnap = await claudeAdapter.probeNativeCapabilities({ cwd: dir, waitForCommandsMs: 100 });
      expect(claudeSnap?.supportsEffort).toBe(true);
      expect(claudeSnap?.availableEfforts).toEqual(["low", "medium", "high", "max"]);
      expect(claudeSnap?.availableModels?.find((m) => m.id === "claude-sonnet-4-6")).toMatchObject({
        supportedEfforts: ["low", "medium", "high"],
        supportsEffort: true,
      });
      expect(claudeSnap?.availableModels?.find((m) => m.id === "claude-opus-4-6")).toMatchObject({
        supportedEfforts: ["low", "medium", "high", "max"],
        supportsEffort: true,
      });
      expect(claudeSnap?.availableModels?.find((m) => m.id === "claude-haiku-4-5")).toMatchObject({
        supportedEfforts: [],
        supportsEffort: false,
      });

      const geminiSnap = await geminiAdapter.probeNativeCapabilities({ cwd: dir, waitForCommandsMs: 100 });
      expect(geminiSnap?.supportsEffort).toBe(false);
      expect(geminiSnap?.availableEfforts).toBeUndefined();
      expect(geminiSnap?.availableModels?.[0]).toMatchObject({
        id: "gemini-2.5-pro",
        supportedEfforts: [],
        supportsEffort: false,
      });
    } finally {
      await claudeAdapter.dispose();
      await geminiAdapter.dispose();
    }
  });
});
