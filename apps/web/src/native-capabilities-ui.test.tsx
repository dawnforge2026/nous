import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  ProviderNativeCapabilitiesSnapshot,
  ProviderSlashCommand,
  SessionSummary,
} from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import type { PromptTemplateRecord } from "./lib/prompt-templates.js";
import {
  buildSlashPickerEntries,
  filterNativeSlashCommands,
  formatNativeCommandActionBadge,
  PromptTemplatePicker,
} from "./components/conversation/PromptTemplatePicker.js";
import {
  ConversationComposer,
  formatContextWindowBadge,
  resolveFriendlyModelLabel,
  serializePromptWithNativePrefix,
  shouldShowModelIdSubtitle,
} from "./components/conversation/ConversationComposer.js";
import { SLASH_COMMANDS } from "./components/conversation/helpers.js";
import {
  formatProviderShortBadge,
  getCustomWorkflowModes,
  hasActiveExtraConfigOption,
  isActiveGoalState,
  isPermissionShadowedModeSemantic,
  matchesNativeMetaEvent,
  mergeLiveNativeSnapshot,
  reconcileEffortForProvider,
  resolveEffortChoices,
  resolveModelEffortState,
  resolveTogglePlanModeId,
} from "./components/conversation/useSessionNativeCapabilities.js";
import { buildComposerModelGroups } from "./components/conversation/useConversationActions.js";
import { ContextWaterLevelPopover } from "./components/ui/ContextWaterLevelPopover.js";

const CLAUDE_NATIVE_COMMANDS: ProviderSlashCommand[] = [
  {
    name: "plan",
    description: "Enter or exit Plan mode",
    tier: "workflow",
    action: "mode_toggle",
    semanticTags: ["plan"],
    targetModeId: "plan",
  },
  {
    name: "compact",
    description: "Compact conversation history in-place",
    tier: "workflow",
    action: "immediate",
    semanticTags: ["compact"],
  },
  {
    name: "goal",
    description: "Run an autonomous long-horizon goal",
    inputHint: "<objective>",
    tier: "workflow",
    action: "prompt_prefix",
    semanticTags: ["goal"],
  },
  {
    name: "code-review",
    description: "Review current branch diff",
    inputHint: "<branch or PR>",
    tier: "workflow",
    action: "prompt_prefix",
    semanticTags: ["review"],
  },
  {
    name: "status",
    description: "Show account quota & limits",
    tier: "info",
    action: "immediate",
    semanticTags: ["quota"],
  },
  {
    name: "custom-deploy",
    description: "Run custom deploy workflow (user)",
    tier: "skill",
    action: "prompt_prefix",
    semanticTags: ["skill"],
  },
  {
    name: "clear",
    description: "Clear history",
    tier: "blocked",
    action: "nous_remap",
    semanticTags: ["remap", "clear"],
    remapTarget: "/new",
  },
  {
    name: "logout",
    description: "Sign out CLI",
    tier: "blocked",
    action: "blocked",
    semanticTags: ["blocked"],
  },
];

const SAMPLE_TEMPLATES: PromptTemplateRecord[] = [
  {
    name: "code-review",
    title: "Code Review Template",
    description: "Structured code review template",
    category: "review",
    variables: [],
    body: "Please review this diff carefully.",
    source: "builtin",
  },
];

function makeCapabilities(
  overrides: Partial<ProviderNativeCapabilitiesSnapshot> = {},
): ProviderNativeCapabilitiesSnapshot {
  return {
    provider: "claude-acp",
    source: "live",
    availableCommands: CLAUDE_NATIVE_COMMANDS,
    availableModes: [
      { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
      {
        id: "plan",
        name: "Plan",
        description: "Output a full plan before editing",
        semantic: "plan",
        requiresWritePermission: false,
      },
      {
        id: "acceptEdits",
        name: "Accept Edits",
        description: "Auto-accept file edits",
        semantic: "accept_edits",
        requiresWritePermission: true,
      },
    ],
    currentModeId: "default",
    extraConfigOptions: [
      {
        id: "fast",
        name: "Fast mode",
        description: "Lower latency output",
        type: "select",
        currentValue: "off",
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
      {
        id: "ultracode",
        name: "Ultracode",
        type: "select",
        currentValue: "on",
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ],
    supportsCompact: true,
    goalState: null,
    updatedAt: 1_798_350_000_000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_native_ui",
    botId: "bot_1",
    nodeId: "node_1",
    provider: "claude-acp",
    model: "claude-sonnet-4-6",
    effort: "high",
    currentModeId: "default",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 60_000,
    totalCachedTokens: 30_000,
    totalOutputTokens: 12_000,
    lastTurnContextTokens: 45_000,
    peakContextTokens: 150_000,
    contextWindowTokens: 200_000,
    createdAt: 1_798_350_000_000,
    updatedAt: 1_798_350_001_000,
    ...overrides,
  };
}

describe("PR 2 Web ACP Native Slash Picker, Mode Capsule, Extra ConfigOptions & Compact UI", () => {
  it("builds 3-section `/` picker, folds Tier 3 skills when empty, excludes blocked, and matches semantic tags", () => {
    // Empty query: Tier 1 workflow + Tier 2 info shown; Tier 3 skill & Tier 4 blocked/remap hidden
    const empty = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "");
    expect(empty.primary.map((c) => c.name)).toEqual([
      "plan",
      "compact",
      "goal",
      "code-review",
      "status",
    ]);
    expect(empty.skills).toEqual([]);

    // Semantic tag search: /review finds /code-review (Claude) and /review (Codex)
    const reviewHit = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "review");
    expect(reviewHit.primary.map((c) => c.name)).toEqual(["code-review"]);

    // Semantic tag search: /quota finds /status
    const quotaHit = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "quota");
    expect(quotaHit.primary.map((c) => c.name)).toEqual(["status"]);

    // Tier 3 skill surfaces ONLY when searching
    const skillHit = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "deploy");
    expect(skillHit.skills.map((c) => c.name)).toEqual(["custom-deploy"]);

    // Tier 4 blocked is NEVER shown even when explicitly searched
    const blockedHit = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "logout");
    expect(blockedHit.primary).toEqual([]);
    expect(blockedHit.skills).toEqual([]);

    // Tier 4 nous_remap (/clear -> /new) surfaces on search with remap badge
    const remapHit = filterNativeSlashCommands(CLAUDE_NATIVE_COMMANDS, "clear");
    expect(remapHit.primary.map((c) => c.name)).toEqual(["clear"]);
    expect(formatNativeCommandActionBadge(remapHit.primary[0]!)).toBe("→ /new");

    // Combined 3-section ordering: native -> Nous commands -> templates (no shadowing on identical name)
    const entries = buildSlashPickerEntries({
      templates: SAMPLE_TEMPLATES,
      commands: SLASH_COMMANDS,
      nativeCommands: CLAUDE_NATIVE_COMMANDS,
      query: "",
      includeCommands: true,
    });
    const firstNativeIdx = entries.findIndex((e) => e.kind === "native");
    const firstCmdIdx = entries.findIndex((e) => e.kind === "command");
    const firstTplIdx = entries.findIndex((e) => e.kind === "template");
    expect(firstNativeIdx).toBe(0);
    expect(firstCmdIdx).toBeGreaterThan(firstNativeIdx);
    expect(firstTplIdx).toBeGreaterThan(firstCmdIdx);
    // Identically named template ("code-review") and native command ("code-review") coexist without shadowing
    expect(entries.some((e) => e.id === "native:code-review")).toBe(true);
    expect(entries.some((e) => e.id === "tpl:code-review")).toBe(true);
  });

  it("renders 3-section PromptTemplatePicker markup with Provider badge and search-only CLI skills section", () => {
    const emptyEntries = buildSlashPickerEntries({
      templates: SAMPLE_TEMPLATES,
      commands: SLASH_COMMANDS,
      nativeCommands: CLAUDE_NATIVE_COMMANDS,
      query: "",
      includeCommands: true,
    });
    const htmlEmpty = renderToStaticMarkup(
      createElement(PromptTemplatePicker, {
        open: true,
        mode: "slash",
        entries: emptyEntries,
        activeIdx: 0,
        providerBadge: formatProviderShortBadge("claude-acp"),
        capabilitiesSource: "fallback",
        onChangeActiveIdx: () => undefined,
        onSelectEntry: () => undefined,
        onOpenManager: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(htmlEmpty).toContain("slash-section-native");
    expect(htmlEmpty).toContain("⚡ 原生指令");
    expect(htmlEmpty).toContain("Claude");
    expect(htmlEmpty).toContain('data-testid="slash-picker-fallback-badge"');
    expect(htmlEmpty).toContain("基线");
    expect(htmlEmpty).toContain("🧭 Nous 快捷动作");
    expect(htmlEmpty).toContain("📄 提示词模板");
    expect(htmlEmpty).toContain("切模式");
    expect(htmlEmpty).toContain("立即执行");
    expect(htmlEmpty).toContain("&lt;参数&gt;");
    expect(htmlEmpty).not.toContain("slash-section-cli-skills");
    expect(htmlEmpty).not.toContain("logout");

    // Once source upgrades to "live", the muted "基线" cue vanishes automatically
    const htmlLive = renderToStaticMarkup(
      createElement(PromptTemplatePicker, {
        open: true,
        mode: "slash",
        entries: emptyEntries,
        activeIdx: 0,
        providerBadge: formatProviderShortBadge("claude-acp"),
        capabilitiesSource: "live",
        onChangeActiveIdx: () => undefined,
        onSelectEntry: () => undefined,
        onOpenManager: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(htmlLive).not.toContain('data-testid="slash-picker-fallback-badge"');

    const skillEntries = buildSlashPickerEntries({
      templates: SAMPLE_TEMPLATES,
      commands: SLASH_COMMANDS,
      nativeCommands: CLAUDE_NATIVE_COMMANDS,
      query: "deploy",
      includeCommands: true,
    });
    const htmlSkill = renderToStaticMarkup(
      createElement(PromptTemplatePicker, {
        open: true,
        mode: "slash",
        entries: skillEntries,
        activeIdx: 0,
        providerBadge: formatProviderShortBadge("antigravity"),
        onChangeActiveIdx: () => undefined,
        onSelectEntry: () => undefined,
        onOpenManager: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(htmlSkill).toContain("slash-section-cli-skills");
    expect(htmlSkill).toContain("🧩 CLI 技能");
    expect(htmlSkill).toContain("/custom-deploy");
  });

  it("serializes prompt_prefix chip cleanly and toggles Plan mode, extraConfigOptions, and Effort max", () => {
    const goalCmd = CLAUDE_NATIVE_COMMANDS.find((c) => c.name === "goal")!;
    expect(serializePromptWithNativePrefix(goalCmd, "Ship PR 2")).toBe("/goal Ship PR 2");
    expect(serializePromptWithNativePrefix(goalCmd, "   ")).toBe("/goal");
    expect(serializePromptWithNativePrefix(null, "plain prompt")).toBe("plain prompt");

    const caps = makeCapabilities();
    expect(resolveTogglePlanModeId(caps.availableModes, "default")).toBe("plan");
    expect(resolveTogglePlanModeId(caps.availableModes, "plan")).toBe("default");
    expect(resolveTogglePlanModeId([], "default")).toBeNull();

    expect(hasActiveExtraConfigOption(caps.extraConfigOptions)).toBe(true);
    expect(
      hasActiveExtraConfigOption([
        {
          id: "fast",
          name: "Fast mode",
          type: "select",
          currentValue: "off",
          options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
        },
      ]),
    ).toBe(false);

    // Honest effort choices: exclude bogus `max` and keep Pi static fallback conservative (NO `xhigh` without live data)
    expect(resolveEffortChoices("agy-acp", "high")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveEffortChoices("agy-acp", "high")).not.toContain("max");
    expect(resolveEffortChoices("pi-acp", "medium")).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(resolveEffortChoices("pi-acp", "medium")).not.toContain("xhigh");
    expect(resolveEffortChoices("pi-acp", "medium")).not.toContain("max");
    expect(resolveEffortChoices("claude-acp", "high")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveEffortChoices("claude-acp", "max")).toContain("max");
    expect(
      resolveEffortChoices("claude-acp", "high", ["low", "medium", "high", "max"]),
    ).toEqual(["low", "medium", "high", "max"]);
    expect(resolveEffortChoices("agy-acp", "high", ["low", "medium", "high"])).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(reconcileEffortForProvider("max", "agy-acp")).toBe("xhigh");
    expect(reconcileEffortForProvider("off", "agy-acp")).toBe("low");
    expect(reconcileEffortForProvider("off", "pi-acp")).toBe("off");
    expect(formatProviderShortBadge("antigravity")).toBe("AGY");
    expect(formatProviderShortBadge("agy-acp")).toBe("AGY");
    expect(formatProviderShortBadge("agy")).toBe("AGY");
    expect(formatProviderShortBadge("gemini-cli")).toBe("Gemini");
    expect(formatProviderShortBadge("gemini-acp")).toBe("Gemini");
    expect(formatProviderShortBadge("pi-acp")).toBe("Pi");
    expect(formatProviderShortBadge("codex-acp")).toBe("Codex");
    expect(formatProviderShortBadge("claude-acp")).toBe("Claude");
    expect(formatProviderShortBadge("opencode")).toBe("OpenCode");
    expect(formatContextWindowBadge(1_000_000)).toBe("1M");
    expect(formatContextWindowBadge(272_000)).toBe("272K");
    expect(formatContextWindowBadge(200_000)).toBe("200K");
    expect(formatContextWindowBadge(undefined)).toBeNull();
    expect(shouldShowModelIdSubtitle("gemini-2.5-pro", "Gemini 2.5 Pro")).toBe(true);
    expect(shouldShowModelIdSubtitle("o3", "o3")).toBe(false);
    expect(isActiveGoalState({ objective: "Fix tests", status: "running" })).toBe(true);
    expect(isActiveGoalState({ objective: "Fix tests", status: "completed" })).toBe(false);

    // Permission-shadowed mode filtering & fallback -> live snapshot upgrade
    expect(isPermissionShadowedModeSemantic("default")).toBe(true);
    expect(isPermissionShadowedModeSemantic("accept_edits")).toBe(true);
    expect(isPermissionShadowedModeSemantic("auto")).toBe(true);
    expect(isPermissionShadowedModeSemantic("bypass")).toBe(true);
    expect(isPermissionShadowedModeSemantic("plan")).toBe(false);
    expect(isPermissionShadowedModeSemantic("custom")).toBe(false);
    expect(getCustomWorkflowModes(caps.availableModes)).toEqual([]);
    expect(
      getCustomWorkflowModes([
        ...caps.availableModes,
        { id: "architect", name: "Architect", semantic: "custom", requiresWritePermission: false },
      ]).map((m) => m.id),
    ).toEqual(["architect"]);

    const fallbackSnap = makeCapabilities({ source: "fallback" });
    const liveSnap = makeCapabilities({
      source: "live",
      availableCommands: [CLAUDE_NATIVE_COMMANDS[0]!],
    });
    const merged = mergeLiveNativeSnapshot(fallbackSnap, liveSnap);
    expect(merged.source).toBe("live");
    expect(merged.availableCommands.map((c) => c.name)).toEqual(["plan"]);
  });

  it("renders Plan Banner (without bottom Plan pill), guarantees /plan in unified slash picker with active badge, Prefix Chip, Extra Config Badge & Compacting Banner", () => {
    const capsPlan = makeCapabilities({ currentModeId: "plan" });
    const goalCmd = CLAUDE_NATIVE_COMMANDS.find((c) => c.name === "goal")!;
    const html = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ currentModeId: "plan" }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "/",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: SLASH_COMMANDS,
        showSlashHints: true,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        nativeCapabilities: capsPlan,
        activeNativeCommand: goalCmd,
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    expect(html).toContain('data-testid="composer-plan-mode-banner"');
    expect(html).toContain("Plan 模式已开启：先输出完整方案，不直接修改文件");
    expect(html).toContain('data-testid="composer-exit-plan-btn"');
    expect(html).toContain('data-plan-mode="true"');
    expect(html).toContain('data-testid="composer-native-command-chip"');
    expect(html).toContain("⚡ /goal");
    // Always-on bottom Plan pill & standalone `/` button removed from toolbar; `/plan` lives inside unified `+` menu & `/` typing picker!
    expect(html).not.toContain('data-testid="composer-plan-toggle"');
    expect(html).not.toContain('data-testid="composer-slash-btn"');
    expect(html).toContain('data-testid="composer-attach-btn"');
    expect(html).toContain('data-testid="native-slash-option-plan"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain("已开启");
    expect(html).toContain('data-testid="composer-extra-config-active-badge"');
    // Permission-shadowed CLI modes MUST NEVER render in composer toolbar
    expect(html).not.toContain('data-testid="composer-mode-trigger"');
    expect(html).not.toContain('data-testid="composer-custom-mode-trigger"');
    expect(html).not.toContain("Accept Edits");
    expect(html).not.toContain("Bypass");

    // Even when a provider advertises `plan` in availableModes WITHOUT advertising `/plan` in availableCommands,
    // Composer synthesizes `/plan` into the unified `/` menu automatically!
    const htmlSynthesizedPlan = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ currentModeId: "default" }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "/",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: SLASH_COMMANDS,
        showSlashHints: true,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        nativeCapabilities: makeCapabilities({ availableCommands: [] }),
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(htmlSynthesizedPlan).toContain('data-testid="native-slash-option-plan"');
    expect(htmlSynthesizedPlan).toContain('data-active="false"');
    expect(htmlSynthesizedPlan).toContain("切模式");

    // When availableModes is empty, neither Plan toggle nor custom dropdown is rendered
    const htmlNoModes = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ currentModeId: null }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        nativeCapabilities: makeCapabilities({ availableModes: [], extraConfigOptions: [] }),
        compacting: true,
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(htmlNoModes).not.toContain('data-testid="composer-plan-toggle"');
    expect(htmlNoModes).not.toContain('data-testid="composer-mode-trigger"');
    expect(htmlNoModes).not.toContain('data-testid="composer-extra-config-active-badge"');
    expect(htmlNoModes).toContain('data-testid="composer-compacting-banner"');
    expect(htmlNoModes).toContain("底层正在原地压缩上下文");

    // When a provider advertises an orthogonal custom workflow mode, secondary dropdown renders
    const htmlWithCustom = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ currentModeId: "default" }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        nativeCapabilities: makeCapabilities({
          availableModes: [
            { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
            { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
            { id: "architect", name: "Architect", semantic: "custom", requiresWritePermission: false },
          ],
        }),
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(htmlWithCustom).not.toContain('data-testid="composer-plan-toggle"');
    expect(htmlWithCustom).toContain('data-testid="composer-custom-mode-trigger"');
  });

  it("matches live session_native_meta events cleanly and routes them without WS refresh storms", () => {
    const sess = makeSession();
    const caps = makeCapabilities();

    expect(
      matchesNativeMetaEvent({ sessionId: sess.id, snapshot: caps }, sess),
    ).toBe(true);
    expect(
      matchesNativeMetaEvent(
        { nodeId: sess.nodeId, provider: sess.provider, snapshot: caps },
        sess,
      ),
    ).toBe(true);
    expect(
      matchesNativeMetaEvent(
        { nodeId: "other-node", provider: sess.provider, snapshot: caps },
        sess,
      ),
    ).toBe(false);

    expect(classifyDurableWsEvent({ kind: "session_native_meta", sessionId: sess.id })).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });

  it("renders ContextWaterLevelPopover trigger cleanly and preserves Slim-Shell line bounds", () => {
    const waterHtml = renderToStaticMarkup(
      createElement(ContextWaterLevelPopover, {
        contextWaterLevel: { pct: 23, level: "normal", peak: 45_000, window: 200_000, unknown: false },
        labelText: "23%",
        unknownTooltip: "N/A",
        totalInputTokens: 60_000,
        totalCachedTokens: 30_000,
        totalOutputTokens: 12_000,
        segments: [makeSession()],
        activeStreamSessionId: "sess_native_ui",
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
        supportsCompact: true,
        compacting: false,
        isRunning: false,
        onTriggerCompact: () => undefined,
      }),
    );
    expect(waterHtml).toContain('data-testid="context-water-level"');
    expect(waterHtml).toContain("23%");

    // Slim-Shell line count guard
    const here = dirname(fileURLToPath(import.meta.url));
    const stageLines = readFileSync(resolve(here, "components/ConversationStage.tsx"), "utf8").split("\n").length;
    const inspectorLines = readFileSync(resolve(here, "components/RightInspector.tsx"), "utf8").split("\n").length;
    expect(stageLines).toBeLessThan(500);
    expect(inspectorLines).toBeLessThan(500);
  });

  it("filters composer model groups strictly by availableOnNodes, groups by provider, and preserves provider IDs for cross-CLI switching", () => {
    const groups = buildComposerModelGroups({
      providerCatalog: [
        {
          id: "agy-acp",
          label: "Antigravity (ACP)",
          defaultModel: "gemini-3-pro",
          models: [
            { id: "gemini-3-pro", label: "Gemini 3 Pro" },
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
          ],
          availableOnNodes: ["node-1"],
        },
        {
          id: "pi-acp",
          label: "Pi (ACP)",
          defaultModel: "anthropic/claude-sonnet-4",
          models: [{ id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4 (Pi)" }],
          availableOnNodes: ["node-1"],
        },
        {
          id: "codex-acp",
          label: "OpenAI Codex (ACP)",
          defaultModel: "gpt-5.4",
          models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
          availableOnNodes: ["node-other"],
        },
      ],
      sessionProvider: "agy-acp",
      sessionModel: "gemini-3-pro",
      sessionNodeId: "node-1",
      liveAvailableModels: [
        { id: "gemini-3.5-pro-live", label: "Gemini 3.5 Pro Live" },
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
      ],
    });

    // Current provider first, followed by node-available pi-acp; uninstalled codex-acp excluded!
    expect(groups.byProvider.map((g) => g.providerId)).toEqual(["agy-acp", "pi-acp"]);
    expect(groups.byProvider[0]?.isCurrent).toBe(true);
    expect(groups.byProvider[0]?.models.map((m) => m.id)).toEqual([
      "gemini-3.5-pro-live",
      "gemini-3-pro",
    ]);
    expect(groups.byProvider[0]?.models.every((m) => m.provider === "agy-acp")).toBe(true);
    expect(groups.byProvider[1]?.isCurrent).toBe(false);
    expect(groups.byProvider[1]?.models[0]).toMatchObject({
      id: "anthropic/claude-sonnet-4",
      provider: "pi-acp",
    });
    expect(groups.uninstalledProviders).toEqual([
      {
        providerId: "codex-acp",
        providerLabel: "OpenAI Codex (ACP)",
        shortBadge: "Codex",
      },
    ]);
    expect(resolveFriendlyModelLabel(groups, "agy-acp", "gemini-3-pro")).toBe("Gemini 3 Pro");
    expect(resolveFriendlyModelLabel(groups, "agy-acp", "unknown-custom-id")).toBe("unknown-custom-id");

    // Verify composer-model-effort-trigger renders friendly label without `.mono` or obstructive `title` tooltip, and includes hairline divider
    const composerHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({
          provider: "agy-acp",
          model: "gemini-3-pro",
          effort: "high",
        }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: groups,
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(composerHtml).not.toContain("nous-composer-toolbar-divider");
    expect(composerHtml).not.toContain('data-testid="composer-slash-btn"');
    expect(composerHtml).toContain('data-testid="composer-attach-btn"');
    const triggerMatch = /<button[^>]*data-testid="composer-model-effort-trigger"[^>]*>[\s\S]*?<\/button>/.exec(
      composerHtml,
    );
    expect(triggerMatch).not.toBeNull();
    const triggerHtml = triggerMatch![0];
    expect(triggerHtml).toContain("Gemini 3 Pro");
    expect(triggerHtml).not.toContain('data-testid="composer-provider-badge"');
    expect(triggerHtml).not.toContain('class="ui-btn ui-btn-ghost ui-btn-xs mono"');
    expect(triggerHtml).toContain('title="AGY · Gemini 3 Pro · high"');
    expect(triggerHtml).toContain("aria-label=");

    // Per-provider & per-model effort resolution + target-model clamping + unsupported trigger omission
    expect(
      resolveModelEffortState({
        provider: "claude-acp",
        modelSupportedEfforts: ["low", "medium", "high", "max"],
        providerAvailableEfforts: ["low", "medium", "high"],
      }),
    ).toEqual({ choices: ["low", "medium", "high", "max"], supportsEffort: true });

    expect(
      resolveModelEffortState({
        provider: "claude-acp",
        modelSupportedEfforts: [],
        modelSupportsEffort: false,
        providerAvailableEfforts: ["low", "medium", "high", "max"],
      }),
    ).toEqual({ choices: [], supportsEffort: false, unsupportedReason: "model" });

    expect(
      resolveModelEffortState({
        provider: "gemini-cli",
        providerSupportsEffort: false,
      }),
    ).toEqual({ choices: [], supportsEffort: false, unsupportedReason: "provider" });

    expect(reconcileEffortForProvider("max", "claude-acp", ["low", "medium", "high"])).toBe("high");
    expect(reconcileEffortForProvider("xhigh", "agy-acp", ["low", "medium", "high"])).toBe("high");
    expect(reconcileEffortForProvider("off", "codex-acp", ["low", "medium", "high", "xhigh"])).toBe("low");
    expect(reconcileEffortForProvider("high", "gemini-cli", [])).toBe("high");

    const enrichedGroups = buildComposerModelGroups({
      providerCatalog: [
        {
          id: "agy-acp",
          label: "Antigravity (ACP)",
          defaultModel: "gemini-2.5-pro",
          models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }],
          availableOnNodes: ["node-1"],
        },
        {
          id: "codex-acp",
          label: "OpenAI Codex (ACP)",
          defaultModel: "gpt-5.4",
          models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
          availableOnNodes: ["node-1"],
        },
        {
          id: "pi-acp",
          label: "Pi (ACP)",
          defaultModel: "custom/pi-sonnet",
          models: [{ id: "custom/pi-sonnet", label: "Pi Sonnet" }],
          availableOnNodes: ["node-1"],
        },
        {
          id: "claude-acp",
          label: "Claude Code (ACP)",
          defaultModel: "claude-opus-4-6",
          models: [
            {
              id: "claude-opus-4-6",
              label: "Claude Opus 4.6",
              supportedEfforts: ["low", "medium", "high", "max"],
              supportsEffort: true,
            },
          ],
          availableOnNodes: ["node-1"],
          availableEfforts: ["low", "medium", "high", "max"],
          supportsEffort: true,
        },
      ],
      sessionProvider: "agy-acp",
      sessionModel: "gemini-2.5-pro",
      sessionNodeId: "node-1",
    });
    // When all 4 first-class providers are installed on the node, uninstalledProviders MUST be empty
    expect(enrichedGroups.uninstalledProviders).toEqual([]);
    expect(enrichedGroups.byProvider.find((p) => p.providerId === "claude-acp")?.availableEfforts).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);

    const noEffortGroups = buildComposerModelGroups({
      providerCatalog: [
        {
          id: "gemini-cli",
          label: "Gemini CLI (ACP)",
          defaultModel: "gemini-2.5-pro",
          models: [
            { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", supportedEfforts: [], supportsEffort: false },
          ],
          availableOnNodes: ["node-1"],
          supportsEffort: false,
        },
        {
          id: "claude-acp",
          label: "Claude Code (ACP)",
          defaultModel: "claude-opus-4-6",
          models: [
            {
              id: "claude-opus-4-6",
              label: "Claude Opus 4.6",
              supportedEfforts: ["low", "medium", "high", "max"],
              supportsEffort: true,
            },
          ],
          availableOnNodes: ["node-1"],
          availableEfforts: ["low", "medium", "high", "max"],
          supportsEffort: true,
        },
      ],
      sessionProvider: "gemini-cli",
      sessionModel: "gemini-2.5-pro",
      sessionNodeId: "node-1",
    });
    expect(noEffortGroups.byProvider[0]?.supportsEffort).toBe(false);
    expect(noEffortGroups.byProvider[1]?.availableEfforts).toEqual(["low", "medium", "high", "max"]);

    // When active model/provider has supportsEffort === false, trigger omits the effort segment cleanly
    const noEffortComposerHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({
          provider: "gemini-cli",
          model: "gemini-2.5-pro",
          effort: "high",
        }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: noEffortGroups,
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    const noEffTrigger = /<button[^>]*data-testid="composer-model-effort-trigger"[^>]*>[\s\S]*?<\/button>/.exec(
      noEffortComposerHtml,
    )?.[0] ?? "";
    expect(noEffTrigger).toContain('data-supports-effort="false"');
    expect(noEffTrigger).toContain("Gemini 2.5 Pro");
    expect(noEffTrigger).not.toContain("nous-composer-effort-label");

    // Live Pi model supporting ONLY off..high with stale session.effort="xhigh":
    // NEVER resurrects `xhigh` into choices, and reconciles displayed trigger effort to `high`!
    expect(
      resolveModelEffortState({
        provider: "pi-acp",
        currentEffort: "xhigh",
        modelSupportedEfforts: ["off", "minimal", "low", "medium", "high"],
        modelSupportsEffort: true,
        includeCurrentEffort: true,
      }),
    ).toEqual({
      choices: ["off", "minimal", "low", "medium", "high"],
      supportsEffort: true,
    });
    expect(
      resolveModelEffortState({
        provider: "pi-acp",
        currentEffort: "xhigh",
        providerAvailableEfforts: ["off", "minimal", "low", "medium", "high"],
        providerSupportsEffort: true,
        includeCurrentEffort: true,
      }),
    ).toEqual({
      choices: ["off", "minimal", "low", "medium", "high"],
      supportsEffort: true,
    });

    const piStaleGroups = buildComposerModelGroups({
      providerCatalog: [
        {
          id: "pi-acp",
          label: "Pi (ACP)",
          defaultModel: "custom/pi-sonnet",
          models: [
            {
              id: "custom/pi-sonnet",
              label: "Pi Sonnet",
              supportedEfforts: ["off", "minimal", "low", "medium", "high"],
              supportsEffort: true,
            },
          ],
          availableOnNodes: ["node-1"],
          availableEfforts: ["off", "minimal", "low", "medium", "high"],
          supportsEffort: true,
        },
      ],
      sessionProvider: "pi-acp",
      sessionModel: "custom/pi-sonnet",
      sessionNodeId: "node-1",
    });
    const piStaleHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({
          provider: "pi-acp",
          model: "custom/pi-sonnet",
          effort: "xhigh",
        }),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: piStaleGroups,
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    const piStaleTrigger = /<button[^>]*data-testid="composer-model-effort-trigger"[^>]*>[\s\S]*?<\/button>/.exec(
      piStaleHtml,
    )?.[0] ?? "";
    expect(piStaleTrigger).toContain("Pi Sonnet");
    expect(piStaleTrigger).toContain(">high<");
    expect(piStaleTrigger).not.toContain("xhigh");

    // Verify live-refresh wiring in useSessionNativeCapabilities, ConversationComposer, and InspectorSidechatPane
    const hereDir = dirname(fileURLToPath(import.meta.url));
    const hookSrc = readFileSync(
      resolve(hereDir, "components/conversation/useSessionNativeCapabilities.ts"),
      "utf-8",
    );
    expect(hookSrc).toContain("export function useProviderModelCatalog");
    expect(hookSrc).toContain("SESSION_NATIVE_META_EVENT");
    expect(hookSrc).toContain("AbortController");
    const composerSrc = readFileSync(
      resolve(hereDir, "components/conversation/ConversationComposer.tsx"),
      "utf-8",
    );
    expect(composerSrc).toContain("onModelMenuOpen?.()");
    const sidechatSrc = readFileSync(
      resolve(hereDir, "components/inspector/InspectorSidechatPane.tsx"),
      "utf-8",
    );
    expect(sidechatSrc).toContain("useProviderModelCatalog");
    expect(sidechatSrc).toContain("refreshProviderCatalog()");
  });
});
