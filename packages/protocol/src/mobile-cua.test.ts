import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  classifyToolCategory,
  DEFAULT_MCP_TOOL_GROUPS,
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  isLoopbackMobileHost,
  isToolCallMutating,
  MCP_TOOL_GROUPS,
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MOBILE_CUA_PASSWORD_REDACTED,
  MobileCuaActionParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaErrorCodeSchema,
  MobileCuaPointSchema,
  MobileCuaPolicySchema,
  MobileCuaScriptParamsSchema,
  NousProfileConfigSchema,
  RpcMethodSchemas,
} from "./index.js";

const currentDir = dirname(fileURLToPath(import.meta.url));

describe("Mobile CUA PR-1 Protocol Contracts", () => {
  it("keeps mobile-cua.ts 100% pure Zod with zero node:* imports", () => {
    const src = readFileSync(resolve(currentDir, "mobile-cua.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/require\(["']node:/);
    expect(MOBILE_CUA_PASSWORD_REDACTED).toBe("[REDACTED_PASSWORD]");
  });

  it("assigns deterministic -32100..-32119 JSON-RPC error codes strictly disjoint from Desktop CUA", () => {
    const desktopCodes = new Set(Object.values(DESKTOP_CUA_JSONRPC_ERROR_CODES));
    const mobileValues = Object.values(MOBILE_CUA_JSONRPC_ERROR_CODES);

    expect(Object.keys(MOBILE_CUA_JSONRPC_ERROR_CODES).sort()).toEqual(
      [...MobileCuaErrorCodeSchema.options].sort(),
    );
    expect(new Set(mobileValues).size).toBe(mobileValues.length);
    for (const code of mobileValues) {
      expect(code).toBeLessThanOrEqual(-32100);
      expect(code).toBeGreaterThanOrEqual(-32119);
      expect(desktopCodes.has(code)).toBe(false);
    }
  });

  it("registers all 7 mobile.* RPC methods and keeps mutating calls out of read-only failover", () => {
    expect(RpcMethodSchemas["mobile.capabilities"].parse({})).toEqual({});
    expect(RpcMethodSchemas["mobile.devices"].parse({})).toEqual({ includeOffline: false });
    expect(
      RpcMethodSchemas["mobile.preflight"].parse({ deviceId: "emulator-5554", operation: "read" }),
    ).toEqual({ deviceId: "emulator-5554", operation: "read" });
    expect(
      RpcMethodSchemas["mobile.snapshot"].parse({ deviceId: "emulator-5554" }),
    ).toMatchObject({ deviceId: "emulator-5554", maxDepth: 12, interactiveOnly: true, delta: false });
    expect(
      RpcMethodSchemas["mobile.screenshot"].parse({ deviceId: "emulator-5554" }),
    ).toMatchObject({ deviceId: "emulator-5554", format: "png" });
    expect(
      RpcMethodSchemas["mobile.action"].parse({ deviceId: "emulator-5554", action: "back" }),
    ).toMatchObject({ deviceId: "emulator-5554", action: "back", finalObserve: "none" });
    expect(
      RpcMethodSchemas["mobile.script"].parse({
        deviceId: "emulator-5554",
        script: "await dev.back();",
      }),
    ).toMatchObject({ maxOps: 40, timeoutMs: 25_000, finalObserve: "delta_snapshot" });

    // Read-only failover classification
    expect(isToolCallMutating({ name: "nous_mobile_capabilities" })).toBe(false);
    expect(isToolCallMutating({ name: "nous_mobile_devices" })).toBe(false);
    expect(isToolCallMutating({ name: "nous_mobile_snapshot" })).toBe(false);
    expect(isToolCallMutating({ name: "nous_mobile_screenshot" })).toBe(false);
    expect(isToolCallMutating({ name: "mobile.preflight" })).toBe(false);

    // Mutating mobile tools MUST NEVER be treated as read-only
    expect(isToolCallMutating({ name: "nous_mobile_act" })).toBe(true);
    expect(isToolCallMutating({ name: "nous_mobile_script" })).toBe(true);
    expect(isToolCallMutating({ name: "mobile.action" })).toBe(true);
    expect(isToolCallMutating({ name: "mobile.script" })).toBe(true);
  });

  it("classifies nous_mobile_* and mobile.* tools under 'mobile' category and exposes group", () => {
    expect(MCP_TOOL_GROUPS).toContain("mobile");
    expect(DEFAULT_MCP_TOOL_GROUPS).toContain("mobile");
    expect(classifyToolCategory("nous_mobile_capabilities")).toBe("mobile");
    expect(classifyToolCategory("nous_mobile_script")).toBe("mobile");
    expect(classifyToolCategory("mcp__nous-hub__nous_mobile_act")).toBe("mobile");
    expect(classifyToolCategory("mcp:nous-hub:nous_mobile_snapshot")).toBe("mobile");
    expect(classifyToolCategory("mobile.action")).toBe("mobile");
    expect(classifyToolCategory("mobile.script")).toBe("mobile");
  });

  it("enforces opt-in policy defaults, loopback adbHost, and point bounds", () => {
    const defPolicy = MobileCuaPolicySchema.parse({});
    expect(defPolicy.enabled).toBe(false);
    expect(defPolicy.mode).toBe("allowlist_only");
    expect(defPolicy.allowRealDevices).toBe(false);
    expect(defPolicy.allowUnlistedDevices).toBe(false);
    expect(defPolicy.adbHost).toBe("127.0.0.1");
    expect(defPolicy.adbPort).toBe(5037);
    expect(defPolicy.screenshotTtlMs).toBe(900_000);
    expect(defPolicy.maxScreenshotWidth).toBe(1080);

    expect(isLoopbackMobileHost("127.0.0.1")).toBe(true);
    expect(isLoopbackMobileHost("localhost")).toBe(true);
    expect(isLoopbackMobileHost("::1")).toBe(true);
    expect(isLoopbackMobileHost("[::1]")).toBe(true);
    expect(isLoopbackMobileHost("192.168.1.20")).toBe(false);
    expect(isLoopbackMobileHost("0.0.0.0")).toBe(false);

    expect(MobileCuaPolicySchema.safeParse({ adbHost: "192.168.1.50" }).success).toBe(false);
    expect(MobileCuaPolicySchema.safeParse({ adbHost: "example.com" }).success).toBe(false);

    expect(MobileCuaPointSchema.safeParse({ x: 0.5, y: 0.5, space: "screen_norm" }).success).toBe(true);
    expect(MobileCuaPointSchema.safeParse({ x: 1.1, y: 0.5, space: "screen_norm" }).success).toBe(false);
    expect(MobileCuaPointSchema.safeParse({ x: -0.1, y: 0.5, space: "screen_norm" }).success).toBe(false);
    expect(MobileCuaPointSchema.safeParse({ x: -1, y: 10, space: "image_px" }).success).toBe(false);
    expect(MobileCuaPointSchema.safeParse({ x: 320, y: 640, space: "image_px" }).success).toBe(true);

    expect(
      MobileCuaActionParamsSchema.safeParse({ deviceId: "emu-1", action: "tap", durationMs: 5001 })
        .success,
    ).toBe(false);
    expect(
      MobileCuaScriptParamsSchema.safeParse({ deviceId: "emu-1", script: "return 1;", maxOps: 81 })
        .success,
    ).toBe(false);
    expect(
      MobileCuaCapabilitiesSchema.parse({
        available: false,
        androidAvailable: false,
        iosAvailable: false,
        adbWireAvailable: false,
        simctlAvailable: false,
        devicectlAvailable: false,
        idbAvailable: false,
        unavailableReason: "MOBILE_CUA_DISABLED",
      }).unavailableReason,
    ).toBe("MOBILE_CUA_DISABLED");
  });

  it("enforces dual-profile physical isolation for node.mobileCua and preserves schemaVersion=1 backward compatibility", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-mobile-iso" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-mobile-iso" });

    // Backward compatible when mobileCua & allowInsecureMobileCuaTransport are omitted
    const legacyRaw = structuredClone(work) as Record<string, unknown>;
    delete (legacyRaw.hub as Record<string, unknown>).allowInsecureMobileCuaTransport;
    delete (legacyRaw.node as Record<string, unknown>).mobileCua;
    const parsedLegacy = NousProfileConfigSchema.parse(legacyRaw);
    expect(parsedLegacy.hub.allowInsecureMobileCuaTransport).toBe(false);
    expect(parsedLegacy.node.mobileCua).toBeUndefined();

    // Overlapping device allowlist fails isolation
    const overlappingWork = NousProfileConfigSchema.parse({
      ...work,
      node: {
        ...work.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
        },
      },
    });
    const overlappingHome = NousProfileConfigSchema.parse({
      ...home,
      node: {
        ...home.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowlistDevices: [{ deviceId: "EMULATOR-5554", allowWrite: false }],
        },
      },
    });
    const overlapReport = assertProfilesPhysicallyIsolated([overlappingWork, overlappingHome]);
    expect(overlapReport.isolated).toBe(false);
    expect(overlapReport.violations.join("\n")).toContain(
      "overlapping node.mobileCua.allowlistDevices: emulator-5554",
    );

    // Wildcard, allowlist_with_l2, or allowUnlistedDevices fails isolation
    const badModeHome = NousProfileConfigSchema.parse({
      ...home,
      node: {
        ...home.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_with_l2",
          allowUnlistedDevices: true,
          allowlistDevices: [{ deviceId: "emulator-*", allowWrite: false }],
        },
      },
    });
    const badReport = assertProfilesPhysicallyIsolated([overlappingWork, badModeHome]);
    expect(badReport.isolated).toBe(false);
    expect(badReport.violations.join("\n")).toContain("allowUnlistedDevices must be false");
    expect(badReport.violations.join("\n")).toContain('mode must be "allowlist_only"');
    expect(badReport.violations.join("\n")).toContain("must not contain wildcard");

    // Disjoint device allowlists pass isolation
    const disjointHome = NousProfileConfigSchema.parse({
      ...home,
      node: {
        ...home.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowlistDevices: [{ deviceId: "emulator-5556", allowWrite: true }],
        },
      },
    });
    const okReport = assertProfilesPhysicallyIsolated([overlappingWork, disjointHome]);
    expect(okReport.isolated).toBe(true);
    expect(okReport.violations).toEqual([]);
  });
});
