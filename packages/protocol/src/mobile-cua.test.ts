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
  HARD_L2_RULE_IDS,
  inspectApprovalRuleOverrides,
  isHardL2Rule,
  isLoopbackMobileHost,
  isToolCallMutating,
  MCP_TOOL_GROUPS,
  MOBILE_CUA_EPHEMERAL_REF_REGEX,
  MOBILE_CUA_FLOW_SLUG_REGEX,
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MOBILE_CUA_PASSWORD_REDACTED,
  MobileCuaActionParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDeviceInfoSchema,
  MobileCuaDeviceTransportSchema,
  MobileCuaDriverKindSchema,
  MobileCuaDynamicDeviceRuleSchema,
  MobileCuaErrorCodeSchema,
  MobileCuaFlowAssertionSchema,
  MobileCuaFlowLocatorSchema,
  MobileCuaFlowPlatformSchema,
  MobileCuaFlowSchema,
  MobileCuaFlowStepOpSchema,
  MobileCuaPlatformSchema,
  MobileCuaPointSchema,
  MobileCuaPolicySchema,
  MobileCuaProtectedDeviceRuleSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaStreamAckParamsSchema,
  MobileCuaStreamClientControlSchema,
  MobileCuaStreamClosedEventSchema,
  MobileCuaStreamFrameEventSchema,
  MobileCuaStreamStartParamsSchema,
  MobileCuaStreamStopParamsSchema,
  NousProfileConfigSchema,
  RpcMethodSchemas,
  SOFT_L2_RULE_IDS,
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

  it("validates PR-2 MobileCuaFlow locators (rejecting @mN refs), allowlisted ops, stream schemas, RPCs, category & failover safety", () => {
    expect(MOBILE_CUA_FLOW_SLUG_REGEX.test("checkout-flow_1")).toBe(true);
    expect(MOBILE_CUA_FLOW_SLUG_REGEX.test("../escape")).toBe(false);
    expect(MOBILE_CUA_EPHEMERAL_REF_REGEX.test("@m12")).toBe(true);

    // Valid 7 locator strategies
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "resource_id",
        resourceId: "com.example:id/btn_ok",
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "accessibility_id",
        accessibilityId: "btn_submit",
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "role_text",
        role: "button",
        text: "Submit",
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "role_text_contains",
        role: "button",
        textContains: "Sub",
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "role_desc",
        role: "button",
        contentDescContains: "Confirm",
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "path_roles",
        rolePath: ["container", "button"],
      }).success,
    ).toBe(true);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "screen_norm_point",
        pointNorm: { x: 0.5, y: 0.25 },
      }).success,
    ).toBe(true);

    // Strict ephemeral @mN rejection across every field
    expect(
      MobileCuaFlowLocatorSchema.safeParse({ strategy: "resource_id", resourceId: "@m1" }).success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "accessibility_id",
        accessibilityId: "@m2",
      }).success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({ strategy: "role_text", role: "@m3", text: "OK" })
        .success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({ strategy: "role_text", role: "button", text: "@m4" })
        .success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "role_text_contains",
        role: "button",
        textContains: "@m5",
      }).success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "role_desc",
        role: "button",
        contentDescContains: "@m6",
      }).success,
    ).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "path_roles",
        rolePath: ["container", "@m7"],
      }).success,
    ).toBe(false);

    // Strategy required-field enforcement & pointNorm restriction
    expect(MobileCuaFlowLocatorSchema.safeParse({ strategy: "resource_id" }).success).toBe(false);
    expect(
      MobileCuaFlowLocatorSchema.safeParse({
        strategy: "resource_id",
        resourceId: "com.example:id/a",
        pointNorm: { x: 0.5, y: 0.5 },
      }).success,
    ).toBe(false);

    // Allowlisted step ops strictly exclude launch_app, stop_app, open_url, script
    expect(MobileCuaFlowStepOpSchema.safeParse("tap").success).toBe(true);
    expect(MobileCuaFlowStepOpSchema.safeParse("read_value").success).toBe(true);
    for (const forbidden of ["launch_app", "stop_app", "open_url", "script"]) {
      expect(MobileCuaFlowStepOpSchema.safeParse(forbidden).success).toBe(false);
    }

    // Valid assertion & flow
    expect(
      MobileCuaFlowAssertionSchema.safeParse({
        kind: "foreground_app_equals",
        expected: "com.example.app",
      }).success,
    ).toBe(true);
    const validFlow = MobileCuaFlowSchema.parse({
      slug: "sample-flow",
      title: "Sample",
      steps: [
        {
          id: "s1",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example:id/btn" }],
        },
      ],
    });
    expect(validFlow.version).toBe(1);
    expect(validFlow.platform).toBe("any");

    // Stream schemas
    expect(
      MobileCuaStreamStartParamsSchema.parse({ streamId: "s1", deviceId: "emulator-5554" }),
    ).toMatchObject({ maxFps: 5, quality: 70, maxWidth: 720, format: "jpeg" });
    expect(MobileCuaStreamAckParamsSchema.safeParse({ streamId: "s1", seq: 0 }).success).toBe(
      false,
    );
    expect(MobileCuaStreamAckParamsSchema.parse({ streamId: "s1", seq: 1 })).toEqual({
      streamId: "s1",
      seq: 1,
    });
    expect(MobileCuaStreamStopParamsSchema.parse({ streamId: "s1" })).toEqual({ streamId: "s1" });
    expect(
      MobileCuaStreamFrameEventSchema.parse({
        streamId: "s1",
        deviceId: "emulator-5554",
        seq: 1,
        mimeType: "image/jpeg",
        dataBase64: "AAAA",
        width: 720,
        height: 1280,
        timestampMs: 1000,
      }).seq,
    ).toBe(1);
    expect(
      MobileCuaStreamClosedEventSchema.parse({
        streamId: "s1",
        deviceId: "emulator-5554",
        reason: "app_denylisted",
      }).reason,
    ).toBe("app_denylisted");
    expect(MobileCuaStreamClientControlSchema.parse({ type: "ack", seq: 2 }).seq).toBe(2);

    // All 5 new RPCs registered, classified as "mobile", and excluded from read-only failover
    const newRpcs = [
      "mobile.flow_run",
      "mobile.flow_compile",
      "mobile.stream_start",
      "mobile.stream_ack",
      "mobile.stream_stop",
    ] as const;
    for (const method of newRpcs) {
      expect(RpcMethodSchemas[method]).toBeDefined();
      expect(classifyToolCategory(method)).toBe("mobile");
      expect(isToolCallMutating({ name: method })).toBe(true);
    }
    expect(classifyToolCategory("nous_mobile_flow")).toBe("mobile");
    expect(isToolCallMutating({ name: "nous_mobile_flow" })).toBe(true);
  });

  it("supports HarmonyOS platform, harmony_hdc driver, android_scrcpy driver, and backward-compatible capability defaults", () => {
    expect(MobileCuaPlatformSchema.parse("harmony")).toBe("harmony");
    expect(MobileCuaFlowPlatformSchema.parse("harmony")).toBe("harmony");
    expect(MobileCuaDriverKindSchema.parse("harmony_hdc")).toBe("harmony_hdc");
    expect(MobileCuaDriverKindSchema.parse("android_scrcpy")).toBe("android_scrcpy");

    // Backward-compatible parsing when persisted/wire capabilities omit harmonyAvailable & hdcAvailable
    const legacyCaps = MobileCuaCapabilitiesSchema.parse({
      available: true,
      androidAvailable: true,
      iosAvailable: false,
      adbWireAvailable: true,
      simctlAvailable: false,
      devicectlAvailable: false,
      idbAvailable: false,
    });
    expect(legacyCaps.harmonyAvailable).toBe(false);
    expect(legacyCaps.hdcAvailable).toBe(false);

    // Explicit HarmonyOS capabilities
    const harmonyCaps = MobileCuaCapabilitiesSchema.parse({
      available: true,
      androidAvailable: false,
      iosAvailable: false,
      harmonyAvailable: true,
      adbWireAvailable: false,
      simctlAvailable: false,
      devicectlAvailable: false,
      idbAvailable: false,
      hdcAvailable: true,
    });
    expect(harmonyCaps.harmonyAvailable).toBe(true);
    expect(harmonyCaps.hdcAvailable).toBe(true);

    // HarmonyOS device & flow schemas
    const dev = MobileCuaDeviceInfoSchema.parse({
      deviceId: "127.0.0.1:5555",
      name: "Mate 70 Emulator",
      platform: "harmony",
      kind: "emulator",
      state: "online",
      driver: "harmony_hdc",
    });
    expect(dev.platform).toBe("harmony");
    expect(dev.driver).toBe("harmony_hdc");

    expect(
      RpcMethodSchemas["mobile.devices"].parse({ platform: "harmony" }),
    ).toEqual({ platform: "harmony", includeOffline: false });

    const harmonyFlow = MobileCuaFlowSchema.parse({
      slug: "harmony-smoke",
      title: "HarmonyOS Smoke Flow",
      platform: "harmony",
      steps: [
        {
          id: "s1",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "btn_confirm" }],
        },
      ],
    });
    expect(harmonyFlow.platform).toBe("harmony");
  });

  it("validates protectedDevices, dynamic deviceRules (rejecting bare * and /0-/7), HARD/SOFT mobile L2 rules, and symbolic dual-profile isolation", () => {
    expect(MOBILE_CUA_JSONRPC_ERROR_CODES.DEVICE_PROTECTED).toBe(-32117);
    expect(MOBILE_CUA_JSONRPC_ERROR_CODES.POLICY_ESCALATION_REQUIRED).toBe(-32118);
    expect(MobileCuaDeviceTransportSchema.options).toEqual([
      "usb",
      "tcp",
      "wireless",
      "simulator",
      "emulator",
      "hot_http",
      "unknown",
    ]);

    // Hard vs Soft L2 rule invariants
    expect(HARD_L2_RULE_IDS).toContain("mobile_protected_device");
    expect(HARD_L2_RULE_IDS).toContain("mobile_sensitive_app");
    expect(SOFT_L2_RULE_IDS).toContain("mobile_device_read");
    expect(SOFT_L2_RULE_IDS).toContain("mobile_device_write");
    expect(isHardL2Rule("mobile_protected_device")).toBe(true);
    expect(isHardL2Rule("mobile_sensitive_app")).toBe(true);
    expect(isHardL2Rule("mobile_device_write")).toBe(false);

    const inspected = inspectApprovalRuleOverrides({
      mobile_protected_device: "allow_l1",
      mobile_sensitive_app: "ask_session",
      mobile_device_write: "ask_session",
    });
    expect(inspected.blockedHardL2Downgrades.sort()).toEqual([
      "mobile_protected_device",
      "mobile_sensitive_app",
    ]);
    expect(inspected.sanitized.mobile_protected_device).toBe("hard_l2");
    expect(inspected.sanitized.mobile_sensitive_app).toBe("hard_l2");
    expect(inspected.sanitized.mobile_device_write).toBe("ask_session");

    // protectedDevices rejects wildcards and allowReadL1: true
    expect(
      MobileCuaProtectedDeviceRuleSchema.safeParse({ deviceId: "personal-*", action: "deny" }).success,
    ).toBe(false);
    expect(
      MobileCuaProtectedDeviceRuleSchema.safeParse({
        deviceId: "00008130-PERSONAL",
        action: "require_l2",
        allowReadL1: true,
      }).success,
    ).toBe(false);
    const validProtected = MobileCuaProtectedDeviceRuleSchema.parse({
      deviceId: "00008130-PERSONAL",
      action: "require_l2",
    });
    expect(validProtected.allowReadL1).toBe(false);

    // deviceRules rejects bare `*`, `/0`..`/7` CIDRs, empty match, and >24h TTL
    expect(
      MobileCuaDynamicDeviceRuleSchema.safeParse({
        id: "bad-star",
        match: { deviceIdPattern: "*" },
      }).success,
    ).toBe(false);
    expect(
      MobileCuaDynamicDeviceRuleSchema.safeParse({
        id: "bad-cidr-0",
        match: { cidr: "0.0.0.0/0" },
      }).success,
    ).toBe(false);
    expect(
      MobileCuaDynamicDeviceRuleSchema.safeParse({
        id: "bad-cidr-7",
        match: { cidr: "10.0.0.0/7" },
      }).success,
    ).toBe(false);
    expect(
      MobileCuaDynamicDeviceRuleSchema.safeParse({
        id: "bad-empty-match",
        match: {},
      }).success,
    ).toBe(false);
    expect(
      MobileCuaDynamicDeviceRuleSchema.safeParse({
        id: "bad-ttl",
        match: { cidr: "10.0.0.0/16" },
        sessionGrantTtlMs: 86_400_001,
      }).success,
    ).toBe(false);

    // Valid cloud CIDR rule with tuple or object portRange and 2h default TTL
    const cloudRule = MobileCuaDynamicDeviceRuleSchema.parse({
      id: "work-cloud-android",
      match: {
        platform: "android",
        kind: "real",
        transport: "tcp",
        cidr: "10.0.0.0/16",
        portRange: [39000, 39999],
      },
      readDecision: "allow_l1",
      writeDecision: "require_l2_soft",
    });
    expect(cloudRule.sessionGrantTtlMs).toBe(7_200_000);
    expect(cloudRule.match.portRange).toEqual({ min: 39000, max: 39999 });

    // Script screenshotQuality accepted
    expect(
      MobileCuaScriptParamsSchema.parse({
        deviceId: "emu-1",
        script: "return 1;",
        screenshotQuality: 75,
      }).screenshotQuality,
    ).toBe(75);

    // Symbolic dual-profile isolation: `oss` simulators vs `work` cloud CIDR -> DISJOINT (PASS)
    const ossBase = buildDefaultProfileConfig("oss", { baseDir: "/tmp/nous-mobile-sym-iso", port: 8791 });
    const workBase = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-mobile-sym-iso", port: 8787 });

    const ossSimProfile = NousProfileConfigSchema.parse({
      ...ossBase,
      node: {
        ...ossBase.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          protectedDevices: [{ deviceId: "00008130-PERSONAL-USB", action: "deny" }],
          deviceRules: [
            {
              id: "oss-ios-sim",
              match: { platform: "ios", kind: "simulator", transport: "simulator" },
              readDecision: "allow_l1",
              writeDecision: "allow_l1",
            },
          ],
        },
      },
    });
    const workCloudProfile = NousProfileConfigSchema.parse({
      ...workBase,
      node: {
        ...workBase.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowRealDevices: true,
          deviceRules: [
            {
              id: "work-cloud-tcp",
              match: {
                platform: "android",
                kind: "real",
                transport: "tcp",
                cidr: "10.0.0.0/16",
                portRange: { min: 39000, max: 39999 },
              },
              readDecision: "allow_l1",
              writeDecision: "require_l2_soft",
            },
          ],
        },
      },
    });
    const symPass = assertProfilesPhysicallyIsolated([ossSimProfile, workCloudProfile]);
    expect(symPass.isolated).toBe(true);
    expect(symPass.violations).toEqual([]);

    // Disjoint CIDRs on same platform/kind/transport -> PASS
    const labProfile = NousProfileConfigSchema.parse({
      ...ossBase,
      node: {
        ...ossBase.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowRealDevices: true,
          deviceRules: [
            {
              id: "lab-cloud-tcp",
              match: {
                platform: "android",
                kind: "real",
                transport: "tcp",
                cidr: "10.2.0.0/16",
                portRange: { min: 39000, max: 39999 },
              },
              readDecision: "allow_l1",
              writeDecision: "require_l2_soft",
            },
          ],
        },
      },
    });
    expect(assertProfilesPhysicallyIsolated([labProfile, workCloudProfile]).isolated).toBe(true);

    // Overlapping CIDRs (`10.0.1.0/24` inside `10.0.0.0/16`) -> FAIL
    const overlapCidrProfile = NousProfileConfigSchema.parse({
      ...ossBase,
      node: {
        ...ossBase.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          allowRealDevices: true,
          deviceRules: [
            {
              id: "overlap-cidr",
              match: {
                platform: "android",
                kind: "real",
                transport: "tcp",
                cidr: "10.0.1.0/24",
                portRange: { min: 39500, max: 40500 },
              },
              readDecision: "allow_l1",
              writeDecision: "require_l2_soft",
            },
          ],
        },
      },
    });
    const overlapCidrReport = assertProfilesPhysicallyIsolated([overlapCidrProfile, workCloudProfile]);
    expect(overlapCidrReport.isolated).toBe(false);
    expect(overlapCidrReport.violations.join("\n")).toContain("overlapping node.mobileCua claim domains");

    // Cross-profile `protectedDevices` intrusion (`oss` protects `10.0.1.5:39123`, `work` claims `10.0.0.0/16`) -> FAIL
    const protectedIntrusionOss = NousProfileConfigSchema.parse({
      ...ossBase,
      node: {
        ...ossBase.node,
        mobileCua: {
          enabled: true,
          mode: "allowlist_only",
          protectedDevices: [{ deviceId: "10.0.1.5:39123", action: "deny" }],
          deviceRules: [
            {
              id: "oss-ios-sim",
              match: { platform: "ios", kind: "simulator" },
              readDecision: "allow_l1",
              writeDecision: "allow_l1",
            },
          ],
        },
      },
    });
    const intrusionReport = assertProfilesPhysicallyIsolated([protectedIntrusionOss, workCloudProfile]);
    expect(intrusionReport.isolated).toBe(false);
    expect(intrusionReport.violations.join("\n")).toContain("intrudes on oss.node.mobileCua.protectedDevices");
  });
});
