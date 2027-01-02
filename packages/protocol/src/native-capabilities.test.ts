import { describe, expect, it } from "vitest";
import {
  CanonicalTurnEventSchema,
  classifyNativeSlashCommand,
  classifyProviderModeSemantic,
  detectBlockedNativeSlashPrompt,
  EffortLevelSchema,
  EphemeralDeltaEventSchema,
  getBuiltinProviderNativeCapabilitiesFallback,
  isPermissionShadowedModeSemantic,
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
    // Real codex-acp modes: read-only, workspace-write, agent ("Auto review"), agent-full-access ("Full access")
    expect(classifyProviderModeSemantic("read-only", "Read Only")).toEqual({
      semantic: "plan",
      requiresWritePermission: false,
    });
    expect(classifyProviderModeSemantic("workspace-write", "Workspace Write")).toEqual({
      semantic: "accept_edits",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("agent", "Auto review")).toEqual({
      semantic: "auto",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("auto-review", "Auto review")).toEqual({
      semantic: "auto",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("agent-full-access", "Full access")).toEqual({
      semantic: "bypass",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("full-access", "Full access")).toEqual({
      semantic: "bypass",
      requiresWritePermission: true,
    });
    expect(classifyProviderModeSemantic("danger-full-access", "Danger Full Access")).toEqual({
      semantic: "bypass",
      requiresWritePermission: true,
    });
    expect(isWriteCapableModeId("accept-edits")).toBe(true);
    expect(isWriteCapableModeId("workspace-write")).toBe(true);
    expect(isWriteCapableModeId("agent")).toBe(true);
    expect(isWriteCapableModeId("agent-full-access")).toBe(true);
    expect(isWriteCapableModeId("full-access")).toBe(true);
    expect(isWriteCapableModeId("danger-full-access")).toBe(true);
    expect(isWriteCapableModeId("plan")).toBe(false);
    expect(isWriteCapableModeId("read-only")).toBe(false);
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
      }),
    ).toEqual({
      sessionId: "s1",
      provider: "agy-acp",
      nativeSessionRef: "native_1",
      configId: "fast",
      value: "on",
    });
    for (const level of ["L0", "L1", "L2"] as const) {
      expect(
        SessionSetConfigOptionParamsSchema.parse({
          sessionId: "s1",
          provider: "agy-acp",
          nativeSessionRef: "native_1",
          configId: "mode",
          value: "plan",
          permissionLevel: level,
        }).permissionLevel,
      ).toBe(level);
    }
    for (const badLevel of ["L3", "admin", "", 0]) {
      expect(
        SessionSetConfigOptionParamsSchema.safeParse({
          sessionId: "s1",
          provider: "agy-acp",
          nativeSessionRef: "native_1",
          configId: "mode",
          value: "plan",
          permissionLevel: badLevel,
        }).success,
      ).toBe(false);
    }
    expect(snap.source).toBe("live");
  });

  it("identifies permission-shadowed mode semantics cleanly", () => {
    expect(isPermissionShadowedModeSemantic("default")).toBe(true);
    expect(isPermissionShadowedModeSemantic("accept_edits")).toBe(true);
    expect(isPermissionShadowedModeSemantic("auto")).toBe(true);
    expect(isPermissionShadowedModeSemantic("bypass")).toBe(true);
    expect(isPermissionShadowedModeSemantic("plan")).toBe(false);
    expect(isPermissionShadowedModeSemantic("custom")).toBe(false);
  });

  it("provides static built-in fallback catalogs for agy-acp, claude-acp, codex-acp and null for unknown providers", () => {
    const agy = getBuiltinProviderNativeCapabilitiesFallback("AGY-ACP", 1_700_000_000_000);
    expect(agy).not.toBeNull();
    expect(agy!.source).toBe("fallback");
    expect(agy!.supportsCompact).toBe(true);
    expect(agy!.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(agy!.availableCommands.map((c) => c.name)).toEqual([
      "plan",
      "compact",
      "goal",
      "boost",
      "swarm",
      "teamwork",
      "grill-me",
      "schedule",
      "browser",
      "learn",
      "usage",
    ]);
    expect(agy!.availableCommands.find((c) => c.name === "plan")?.action).toBe("mode_toggle");
    expect(agy!.availableCommands.find((c) => c.name === "usage")?.tier).toBe("info");

    const claude = getBuiltinProviderNativeCapabilitiesFallback("claude-acp", 1_700_000_000_000);
    expect(claude).not.toBeNull();
    expect(claude!.source).toBe("fallback");
    expect(claude!.supportsCompact).toBe(true);
    expect(claude!.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(claude!.extraConfigOptions.map((o) => o.id)).toEqual(["fast", "ultracode"]);
    expect(claude!.extraConfigOptions[0]?.options.map((o) => o.value)).toEqual(["off", "on"]);
    expect(claude!.availableCommands.map((c) => c.name)).toEqual([
      "plan",
      "compact",
      "goal",
      "loop",
      "batch",
      "verify",
      "simplify",
      "code-review",
      "security-review",
      "deep-research",
      "usage",
      "context",
      "mcp",
      "recap",
    ]);

    const codex = getBuiltinProviderNativeCapabilitiesFallback("codex-acp", 1_700_000_000_000);
    expect(codex).not.toBeNull();
    expect(codex!.source).toBe("fallback");
    expect(codex!.supportsCompact).toBe(true);
    expect(codex!.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(codex!.availableCommands.map((c) => c.name)).toEqual([
      "plan",
      "compact",
      "goal",
      "review",
      "review-branch",
      "review-commit",
      "status",
      "skills",
      "mcp",
    ]);
    expect(codex!.availableCommands.find((c) => c.name === "goal")?.inputHint).toBe(
      "[<objective>|clear|pause|resume]",
    );
    expect(codex!.availableCommands.find((c) => c.name === "review-branch")?.inputHint).toBe(
      "branch name",
    );
    expect(codex!.availableCommands.find((c) => c.name === "review-commit")?.inputHint).toBe(
      "commit sha",
    );

    // Aliases resolve cleanly; unknown custom provider returns null
    const pi = getBuiltinProviderNativeCapabilitiesFallback("pi-acp", 1_700_000_000_000);
    expect(pi).not.toBeNull();
    expect(pi!.source).toBe("fallback");
    expect(pi!.supportsCompact).toBe(true);
    expect(pi!.currentModeId).toBe("default");
    expect(pi!.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(pi!.availableCommands.map((c) => c.name)).toEqual([
      "plan",
      "compact",
      "context",
      "mcp",
      "swarm",
      "teamwork",
    ]);
    expect(pi!.availableCommands.find((c) => c.name === "plan")?.action).toBe("mode_toggle");
    expect(pi!.availableCommands.find((c) => c.name === "compact")?.action).toBe("immediate");
    expect(pi!.availableCommands.find((c) => c.name === "swarm")).toMatchObject({
      tier: "workflow",
      action: "prompt_prefix",
      inputHint: "<goal>",
    });
    expect(pi!.availableCommands.find((c) => c.name === "teamwork")).toMatchObject({
      tier: "workflow",
      action: "prompt_prefix",
      inputHint: "<goal>",
    });
    expect(getBuiltinProviderNativeCapabilitiesFallback("pi")?.source).toBe("fallback");
    expect(getBuiltinProviderNativeCapabilitiesFallback("claude")?.source).toBe("fallback");
    expect(getBuiltinProviderNativeCapabilitiesFallback("claude-code-acp")?.source).toBe("fallback");
    expect(
      getBuiltinProviderNativeCapabilitiesFallback("claude-code-acp")?.extraConfigOptions.map(
        (o) => o.id,
      ),
    ).toEqual(["fast", "ultracode"]);
    expect(getBuiltinProviderNativeCapabilitiesFallback("codex")?.source).toBe("fallback");
    expect(getBuiltinProviderNativeCapabilitiesFallback("agy")?.source).toBe("fallback");
    expect(getBuiltinProviderNativeCapabilitiesFallback("custom-internal-acp")).toBeNull();
  });
});
