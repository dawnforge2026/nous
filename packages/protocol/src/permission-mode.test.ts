import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApprovalDecisionSchema,
  ApprovalResolutionSchema,
  buildDefaultProfileConfig,
  DEFAULT_OWNER_PERMISSION_MODE,
  NousProfileConfigSchema,
  permissionModeToLegacyAcpPolicy,
  permissionModeToLegacyLevel,
  resolveLegacyPermissionMode,
  resolveRpcPermissionMode,
  RunTurnParamsSchema,
  SessionForkRpcParamsSchema,
  SessionPermissionModeSchema,
} from "./index.js";

describe("PR 1 Protocol: canonical SessionPermissionMode, legacy back-compat, allow_tree coercion & unrestricted profile defaults", () => {
  it("resolves all legacy permissionLevel/permissionPolicy + acpPermissionPolicy combinations deterministically", () => {
    expect(DEFAULT_OWNER_PERMISSION_MODE).toBe("full_access");
    expect(SessionPermissionModeSchema.options).toEqual([
      "full_access",
      "auto_edit",
      "ask",
      "read_only",
    ]);

    // L0 always fails closed to read_only regardless of acpPermissionPolicy
    for (const acp of ["auto_l1", "strict_ask", "bypass", null, undefined] as const) {
      expect(resolveLegacyPermissionMode({ permissionPolicy: "L0", acpPermissionPolicy: acp })).toBe(
        "read_only",
      );
      expect(resolveLegacyPermissionMode({ permissionLevel: "L0", acpPermissionPolicy: acp })).toBe(
        "read_only",
      );
    }

    // (L1 | L2) + strict_ask -> ask
    expect(
      resolveLegacyPermissionMode({ permissionPolicy: "L1", acpPermissionPolicy: "strict_ask" }),
    ).toBe("ask");
    expect(
      resolveLegacyPermissionMode({ permissionPolicy: "L2", acpPermissionPolicy: "strict_ask" }),
    ).toBe("ask");

    // (L1 | L2) + (auto_l1 | bypass | null | undefined) -> full_access
    for (const level of ["L1", "L2"] as const) {
      for (const acp of ["auto_l1", "bypass", null, undefined] as const) {
        expect(
          resolveLegacyPermissionMode({ permissionPolicy: level, acpPermissionPolicy: acp }),
        ).toBe("full_access");
      }
    }

    // Explicit canonical permissionMode takes precedence over legacy fields
    expect(
      resolveLegacyPermissionMode({
        permissionMode: "auto_edit",
        permissionPolicy: "L1",
        acpPermissionPolicy: "bypass",
      }),
    ).toBe("auto_edit");

    // Legacy downgrade helpers
    expect(permissionModeToLegacyLevel("read_only")).toBe("L0");
    expect(permissionModeToLegacyLevel("full_access")).toBe("L1");
    expect(permissionModeToLegacyLevel("auto_edit")).toBe("L1");
    expect(permissionModeToLegacyLevel("ask")).toBe("L1");

    expect(permissionModeToLegacyAcpPolicy("full_access")).toBe("bypass");
    expect(permissionModeToLegacyAcpPolicy("auto_edit")).toBe("auto_l1");
    expect(permissionModeToLegacyAcpPolicy("ask")).toBe("strict_ask");
    expect(permissionModeToLegacyAcpPolicy("read_only")).toBe("strict_ask");
  });

  it("coerces legacy allow_tree to allow_session on deserialization", () => {
    expect(ApprovalDecisionSchema.parse("allow_tree")).toBe("allow_session");
    expect(ApprovalDecisionSchema.parse("allow_session")).toBe("allow_session");
    expect(ApprovalDecisionSchema.parse("allow_once")).toBe("allow_once");
    expect(ApprovalDecisionSchema.parse("reject")).toBe("reject");

    const parsed = ApprovalResolutionSchema.parse({
      approvalId: "appr_1",
      sessionId: "sess_1",
      generation: 1,
      decision: "allow_tree",
      resolvedBy: "owner",
      resolvedAt: Date.now(),
    });
    expect(parsed.decision).toBe("allow_session");
  });

  it("supports optional permissionMode on RPC schemas with rolling-upgrade derivation", () => {
    const runTurn = RunTurnParamsSchema.parse({
      runId: "run_1",
      sessionId: "sess_1",
      generation: 1,
      provider: "claude-acp",
      model: "claude-sonnet-4-5",
      cwd: "/tmp/work",
      userPrompt: "hello",
      permissionMode: "auto_edit",
    });
    expect(runTurn.permissionMode).toBe("auto_edit");
    expect(resolveRpcPermissionMode(runTurn)).toBe("auto_edit");

    // Legacy caller omitting permissionMode
    const legacyRunTurn = RunTurnParamsSchema.parse({
      runId: "run_2",
      sessionId: "sess_2",
      generation: 1,
      provider: "claude-acp",
      model: "claude-sonnet-4-5",
      cwd: "/tmp/work",
      userPrompt: "hello",
      permissionLevel: "L1",
      acpPermissionPolicy: "strict_ask",
    });
    expect(legacyRunTurn.permissionMode).toBeUndefined();
    expect(resolveRpcPermissionMode(legacyRunTurn)).toBe("ask");

    const forkParams = SessionForkRpcParamsSchema.parse({
      provider: "claude-acp",
      nativeSessionRef: "native_1",
      cwd: "/tmp/work",
      permissionMode: "read_only",
    });
    expect(forkParams.permissionMode).toBe("read_only");
  });

  it("sets buildDefaultProfileConfig allowedRoots=[] and workspaceRoots=[rootDir/workspaces], and parses legacy profile.json cleanly", () => {
    const baseDir = "/tmp/nous-test-profiles";
    const cfg = buildDefaultProfileConfig("work", {
      baseDir,
      port: 18787,
    });
    expect(cfg.node.allowedRoots).toEqual([]);
    expect(cfg.node.workspaceRoots).toEqual([join(cfg.paths.rootDir, "workspaces")]);

    // Legacy profile.json with deprecated fields & read_only_l0 parses cleanly
    const legacyParsed = NousProfileConfigSchema.parse({
      ...cfg,
      node: {
        ...cfg.node,
        allowedRoots: ["/tmp/legacy-work"],
        readOnlyRoots: ["/tmp/legacy-ro"],
        acpPermissionPolicy: "auto_l1",
        approvalRules: { safeCleanRoots: ["/tmp/cache"] },
      },
      channels: {
        ...cfg.channels,
        nonOwnerMode: "read_only_l0",
      },
    });
    expect(legacyParsed.node.readOnlyRoots).toEqual(["/tmp/legacy-ro"]);
    expect(legacyParsed.channels.nonOwnerMode).toBe("read_only_l0");

    // Canonical read_only nonOwnerMode also parses cleanly
    const canonicalParsed = NousProfileConfigSchema.parse({
      ...cfg,
      channels: {
        ...cfg.channels,
        nonOwnerMode: "read_only",
      },
    });
    expect(canonicalParsed.channels.nonOwnerMode).toBe("read_only");
  });
});
