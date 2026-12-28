import { describe, expect, it } from "vitest";
import {
  CanonicalTurnEventSchema,
  classifyNativeSlashCommand,
  classifyProviderModeSemantic,
  detectBlockedNativeSlashPrompt,
  EffortLevelSchema,
  EphemeralDeltaEventSchema,
  isWriteCapableModeId,
  ProviderNativeCapabilitiesSnapshotSchema,
  RunTurnParamsSchema,
  SessionNativeMetaPushSchema,
  SessionSetConfigOptionParamsSchema,
  SessionSetModeParamsSchema,
} from "./index.js";

describe("@nous/protocol native ACP slash commands, modes, and config options", () => {
  it("accepts max effort level in EffortLevelSchema and RunTurnParamsSchema", () => {
    expect(EffortLevelSchema.parse("max")).toBe("max");
    expect(EffortLevelSchema.parse("xhigh")).toBe("xhigh");
    const turn = RunTurnParamsSchema.parse({
      runId: "run_1",
      sessionId: "sess_1",
      generation: 1,
      provider: "claude-acp",
      model: "claude-opus-4-6",
      effort: "max",
      cwd: "/tmp/work",
      userPrompt: "/compact",
      modeId: "plan",
      extraConfigOptions: { fast: "on" },
    });
    expect(turn.effort).toBe("max");
    expect(turn.modeId).toBe("plan");
    expect(turn.extraConfigOptions).toEqual({ fast: "on" });
  });

  it("classifies slash commands across all 4 tiers accurately", () => {
    // Tier 1: workflow
    expect(classifyNativeSlashCommand({ name: "/plan", description: "Switch to plan mode" })).toMatchObject({
      name: "plan",
      tier: "workflow",
      action: "mode_toggle",
      targetModeId: "plan",
      semanticTags: ["plan"],
    });
    expect(classifyNativeSlashCommand({ name: "compact", description: "Compact context" })).toMatchObject({
      name: "compact",
      tier: "workflow",
      action: "immediate",
      semanticTags: ["compact"],
    });
    expect(
      classifyNativeSlashCommand({ name: "goal", description: "Run goal loop", inputHint: "<objective>" }),
    ).toMatchObject({
      name: "goal",
      tier: "workflow",
      action: "prompt_prefix",
      inputHint: "<objective>",
      semanticTags: ["goal"],
    });
    expect(classifyNativeSlashCommand({ name: "code-review", description: "Review diff" })).toMatchObject({
      tier: "workflow",
      action: "prompt_prefix",
      semanticTags: ["review"],
    });
    expect(classifyNativeSlashCommand({ name: "boost", description: "Deep boost" })).toMatchObject({
      tier: "workflow",
      action: "prompt_prefix",
    });

    // Tier 2: info
    expect(classifyNativeSlashCommand({ name: "usage", description: "Show usage" })).toMatchObject({
      tier: "info",
      action: "immediate",
      semanticTags: ["quota"],
    });
    expect(classifyNativeSlashCommand({ name: "context", description: "Show context" })).toMatchObject({
      tier: "info",
      action: "immediate",
      semanticTags: ["context"],
    });

    // Tier 3: skill
    expect(classifyNativeSlashCommand({ name: "$my-skill", description: "Codex skill" })).toMatchObject({
      name: "$my-skill",
      tier: "skill",
      action: "prompt_prefix",
    });
    expect(
      classifyNativeSlashCommand({ name: "deploy-check", description: "Verify release (user)" }),
    ).toMatchObject({
      tier: "skill",
      action: "prompt_prefix",
    });

    // Tier 4: nous_remap & blocked
    expect(classifyNativeSlashCommand({ name: "clear", description: "Clear session" })).toMatchObject({
      tier: "blocked",
      action: "nous_remap",
      remapTarget: "/new",
    });
    expect(classifyNativeSlashCommand({ name: "model", description: "Switch model" })).toMatchObject({
      tier: "blocked",
      action: "nous_remap",
      remapTarget: "/model",
    });
    expect(classifyNativeSlashCommand({ name: "logout", description: "Sign out" })).toMatchObject({
      tier: "blocked",
      action: "blocked",
      remapTarget: null,
    });
  });

  it("detects Tier 4 hard-blocked slash prompts while allowing workflows and normal prompts", () => {
    expect(detectBlockedNativeSlashPrompt("/logout").blocked).toBe(true);
    expect(detectBlockedNativeSlashPrompt("  /remote-control start").blocked).toBe(true);
    expect(detectBlockedNativeSlashPrompt("/plugin install foo").blocked).toBe(true);
    expect(detectBlockedNativeSlashPrompt("/compact").blocked).toBe(false);
    expect(detectBlockedNativeSlashPrompt("/goal ship PR 1").blocked).toBe(false);
    expect(detectBlockedNativeSlashPrompt("please run /logout later").blocked).toBe(false);
  });

  it("classifies mode semantics and write-permission requirements accurately", () => {
    expect(classifyProviderModeSemantic("default")).toEqual({
      semantic: "default",
      requiresWritePermission: false,
    });
    expect(classifyProviderModeSemantic("plan")).toEqual({
      semantic: "plan",
      requiresWritePermission: false,
    });
    expect(classifyProviderModeSemantic("accept-edits")).toEqual({
      semantic: "accept_edits",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("acceptEdits")).toEqual({
      semantic: "accept_edits",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("auto")).toEqual({
      semantic: "auto",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("bypassPermissions")).toEqual({
      semantic: "bypass",
      requiresWritePermission: true,
    });
    expect(isWriteCapableModeId("accept-edits")).toBe(true);
    expect(isWriteCapableModeId("plan")).toBe(false);
  });

  it("validates NativeMetaEvent, snapshot, and RPC schemas", () => {
    const evt = {
      type: "native_meta" as const,
      provider: "agy-acp",
      nativeSessionRef: "native_1",
      availableCommands: [classifyNativeSlashCommand({ name: "compact", description: "Compact" })],
      availableModes: [
        {
          id: "plan",
          name: "Plan",
          description: "Read-only planning",
          semantic: "plan" as const,
          requiresWritePermission: false,
        },
      ],
      currentModeId: "plan",
      extraConfigOptions: [
        {
          id: "fast",
          name: "Fast Mode",
          type: "select" as const,
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
      supportsCompact: true,
      updatedAt: Date.now(),
    };
    expect(EphemeralDeltaEventSchema.parse(evt).type).toBe("native_meta");
    expect(CanonicalTurnEventSchema.parse(evt).type).toBe("native_meta");

    const snap = ProviderNativeCapabilitiesSnapshotSchema.parse({
      provider: "agy-acp",
      availableCommands: evt.availableCommands,
      availableModes: evt.availableModes,
      currentModeId: "plan",
      extraConfigOptions: evt.extraConfigOptions,
      supportsCompact: true,
      updatedAt: evt.updatedAt,
    });
    expect(SessionNativeMetaPushSchema.parse({ nodeId: "n1", sessionId: "s1", snapshot: snap }).snapshot.supportsCompact).toBe(true);
    expect(
      SessionSetModeParamsSchema.parse({
        sessionId: "s1",
        provider: "agy-acp",
        nativeSessionRef: "native_1",
        modeId: "plan",
      }).modeId,
    ).toBe("plan");
    expect(
      SessionSetConfigOptionParamsSchema.parse({
        sessionId: "s1",
        provider: "agy-acp",
        nativeSessionRef: "native_1",
        configId: "fast",
        value: "on",
      }).value,
    ).toBe("on");
  });
});
