import { describe, expect, it } from "vitest";
import type {
  MobileCuaDeviceInfo,
  MobileCuaElementNode,
  MobileCuaFlowInput,
  MobileCuaStreamClosedEvent,
  MobileCuaStreamFrameEvent,
} from "@nous/protocol";
import {
  MobileCuaBridge,
  type MobileCuaBackendActionPayload,
  type MobileCuaDriverBackend,
} from "./mobile-cua.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function createMockMobileBackend(opts?: {
  initialFg?: string;
  initialState?: MobileCuaDeviceInfo["state"];
  kind?: MobileCuaDeviceInfo["kind"];
  platform?: MobileCuaDeviceInfo["platform"];
}) {
  let foregroundApp = opts?.initialFg ?? "com.example.shop";
  let state: MobileCuaDeviceInfo["state"] = opts?.initialState ?? "online";
  let queryVal = "";
  let statusText = "Idle";
  let submitButtonId = "com.example.shop:id/btn_submit";
  let submitButtonText = "Submit";
  let showOptionalBanner = false;
  let treeCaptures = 0;
  let screenshotCaptures = 0;
  const actionsLog: MobileCuaBackendActionPayload[] = [];

  const platform = opts?.platform ?? "android";
  const kind = opts?.kind ?? "emulator";
  const deviceId = platform === "ios" ? "ios-sim-flow-1" : "emulator-5554";

  const buildNodes = (): MobileCuaElementNode[] => {
    const nodes: MobileCuaElementNode[] = [
      {
        ref: "@raw1",
        role: "button",
        ...(platform === "android"
          ? { resourceId: "com.example.shop:id/btn_search" }
          : { accessibilityId: "btn_search" }),
        text: "Search",
        contentDesc: "Open Search",
        bounds: { x: 20, y: 100, width: 200, height: 80 },
        clickable: true,
        enabled: true,
        interactive: true,
      },
      {
        ref: "@raw2",
        role: "text_field",
        ...(platform === "android"
          ? { resourceId: "com.example.shop:id/input_query" }
          : { accessibilityId: "input_query" }),
        text: queryVal,
        contentDesc: "Search Query",
        bounds: { x: 20, y: 200, width: 600, height: 80 },
        clickable: true,
        editable: true,
        enabled: true,
        interactive: true,
      },
      {
        ref: "@raw3",
        role: "button",
        ...(platform === "android"
          ? { resourceId: submitButtonId }
          : { accessibilityId: submitButtonId }),
        text: submitButtonText,
        contentDesc: "Confirm Search",
        bounds: { x: 20, y: 300, width: 200, height: 80 },
        clickable: true,
        enabled: true,
        interactive: true,
      },
      {
        ref: "@raw4",
        role: "text",
        ...(platform === "android"
          ? { resourceId: "com.example.shop:id/txt_status" }
          : { accessibilityId: "txt_status" }),
        text: statusText,
        bounds: { x: 20, y: 420, width: 600, height: 60 },
        clickable: false,
        enabled: true,
        interactive: false,
      },
      {
        ref: "@raw5",
        role: "secure_text_field",
        ...(platform === "android"
          ? { resourceId: "com.example.shop:id/input_pin" }
          : { accessibilityId: "input_pin" }),
        text: "998877",
        bounds: { x: 20, y: 500, width: 400, height: 80 },
        clickable: true,
        editable: true,
        isPassword: true,
        interactive: true,
      },
    ];
    if (showOptionalBanner) {
      nodes.push({
        ref: "@raw6",
        role: "button",
        resourceId: "com.example.shop:id/btn_dismiss_promo",
        text: "Dismiss",
        bounds: { x: 20, y: 600, width: 200, height: 60 },
        clickable: true,
        interactive: true,
      });
    }
    return nodes;
  };

  const backend: MobileCuaDriverBackend = {
    async probeCapabilities() {
      return {
        available: true,
        androidAvailable: platform === "android",
        iosAvailable: platform === "ios",
        adbWireAvailable: platform === "android",
        simctlAvailable: platform === "ios",
        devicectlAvailable: false,
        idbAvailable: false,
      };
    },
    async listDevices() {
      return [
        {
          deviceId,
          name: "Mock Flow Device",
          platform,
          kind,
          state,
          screenSize: { width: 1080, height: 2400 },
          foregroundApp,
          driver: "mock",
        },
      ];
    },
    async getForegroundApp() {
      return foregroundApp;
    },
    async captureTree() {
      treeCaptures += 1;
      return {
        driverUsed: "mock",
        foregroundApp,
        screenSize: { width: 1080, height: 2400 },
        nodes: buildNodes(),
      };
    },
    async captureScreenshot() {
      screenshotCaptures += 1;
      return {
        driverUsed: "mock",
        foregroundApp,
        mimeType: "image/png",
        data: PNG_1X1,
        screenSize: { width: 1080, height: 2400 },
      };
    },
    async executeAction(payload) {
      actionsLog.push(payload);
      if (payload.action === "type_text") {
        queryVal = payload.text ?? "";
      } else if (payload.action === "tap" && payload.targetNode?.text === submitButtonText) {
        statusText = `Found:${queryVal}`;
      }
      return { driverUsed: "mock" };
    },
  };

  return {
    deviceId,
    backend,
    actionsLog,
    setForegroundApp: (app: string) => {
      foregroundApp = app;
    },
    setDeviceState: (s: MobileCuaDeviceInfo["state"]) => {
      state = s;
    },
    setSubmitDrift: (newId: string, newText: string) => {
      submitButtonId = newId;
      submitButtonText = newText;
    },
    setStatusText: (t: string) => {
      statusText = t;
    },
    setShowOptionalBanner: (v: boolean) => {
      showOptionalBanner = v;
    },
    getTreeCaptures: () => treeCaptures,
    getScreenshotCaptures: () => screenshotCaptures,
  };
}

describe("Mobile CUA PR-2: Trajectory Compiler, 0-LLM Flow Runner, Self-Healing & Real-ack Stream", () => {
  it("records secret-free bounded trajectory (skipping passwords & raw text) and compiles ranked stable locators with zero @mN refs", async () => {
    const mock = createMockMobileBackend();
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: mock.deviceId, platform: "android", kind: "emulator", allowWrite: true }],
      },
      backend: mock.backend,
    });

    const snap = await bridge.snapshot({ deviceId: mock.deviceId, interactiveOnly: false });
    expect(snap.redactedPasswordCount).toBe(1);

    const secretInput = "super-secret-query-9911";
    await bridge.action({ deviceId: mock.deviceId, action: "tap", target: "@m1", snapshotId: snap.snapshotId });
    await bridge.action({
      deviceId: mock.deviceId,
      action: "type_text",
      target: "@m2",
      snapshotId: snap.snapshotId,
      text: secretInput,
    });
    await bridge.action({ deviceId: mock.deviceId, action: "tap", target: "@m3", snapshotId: snap.snapshotId });
    // Attempting tap on password node (@m5) must NOT enter trajectory
    await bridge.action({ deviceId: mock.deviceId, action: "tap", target: "@m5", snapshotId: snap.snapshotId });
    // Non-compilable op launch_app must NOT enter trajectory
    await bridge.action({ deviceId: mock.deviceId, action: "launch_app", appId: "com.example.shop" });

    const traj = bridge.getTrajectory(mock.deviceId);
    expect(traj).toHaveLength(3);
    expect(JSON.stringify(traj)).not.toContain(secretInput);
    expect(traj[1]?.parameterizedText).toBe(true);
    expect(traj[1]?.inputHint).toBe("input_query");

    const compiled = await bridge.compileFlow({
      deviceId: mock.deviceId,
      slug: "shop-search",
      title: "Shop Search",
    });

    expect(compiled.slug).toBe("shop-search");
    expect(compiled.platform).toBe("android");
    expect(compiled.appId).toBe("com.example.shop");
    expect(compiled.steps).toHaveLength(3);
    expect(JSON.stringify(compiled)).not.toContain(secretInput);
    expect(JSON.stringify(compiled)).not.toMatch(/@m\d+/);
    // Ranked stable locators: resource_id first
    expect(compiled.steps[0]?.locators?.[0]).toEqual({
      strategy: "resource_id",
      resourceId: "com.example.shop:id/btn_search",
    });
    expect(compiled.steps[1]?.op).toBe("type_text");
    expect(compiled.steps[1]?.value).toBe("{{inputs.input_query}}");
    expect(compiled.inputs.map((i) => i.key)).toEqual(["input_query"]);

    // Verify 64-entry ring buffer cap
    for (let i = 0; i < 80; i++) {
      await bridge.action({ deviceId: mock.deviceId, action: "back" });
    }
    expect(bridge.getTrajectory(mock.deviceId)).toHaveLength(64);
    await bridge.dispose();
  });

  it("executes 0-LLM compiled flow with 5-kind assertions, optional skip, input scrubbing, and snapshot reuse", async () => {
    const mock = createMockMobileBackend();
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: mock.deviceId, platform: "android", kind: "emulator", allowWrite: true }],
      },
      backend: mock.backend,
    });

    const flow: MobileCuaFlowInput = {
      slug: "shop-flow",
      version: 1,
      title: "Shop Search & Verify",
      platform: "android",
      appId: "com.example.shop",
      inputs: [{ key: "q", type: "string", required: true }],
      steps: [
        {
          id: "s_opt_promo",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/btn_dismiss_promo" }],
          optional: true,
          timeoutMs: 120,
        },
        {
          id: "s_tap_search",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/btn_search" }],
        },
        {
          id: "s_type_query",
          op: "type_text",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/input_query" }],
          value: "{{inputs.q}}",
        },
        {
          id: "s_tap_submit",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/btn_submit" }],
        },
        {
          id: "s_read_status",
          op: "read_value",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/txt_status" }],
          saveAs: "status",
        },
      ],
      assertions: [
        { kind: "foreground_app_equals", expected: "com.example.shop" },
        {
          kind: "element_visible",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/txt_status" }],
        },
        {
          kind: "element_hidden",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/btn_dismiss_promo" }],
        },
        {
          kind: "element_text_contains",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/txt_status" }],
          expected: "Found:",
        },
        { kind: "output_non_empty", outputKey: "status" },
      ],
    };

    const res = await bridge.runFlow({
      deviceId: mock.deviceId,
      flow,
      inputs: { q: "secret-widget-42" },
      finalObserve: "delta_snapshot",
    });

    expect(res.status).toBe("completed");
    expect(res.stepsExecuted).toBe(4); // optional step skipped cleanly
    expect(res.assertionsPassed).toBe(5);
    expect(res.totalAssertions).toBe(5);
    // Input value scrubbed from output!
    expect(String(res.outputs.status)).toContain("Found:");
    expect(String(res.outputs.status)).not.toContain("secret-widget-42");
    expect(String(res.outputs.status)).toContain("[redacted text, 16 chars]");
    expect(res.finalSnapshot?.snapshotId).toBeTruthy();

    await bridge.dispose();
  });

  it("returns single-point needs_heal with redacted recoverySnapshot on UI drift and NEVER downgrades hard security/lifecycle errors", async () => {
    const mock = createMockMobileBackend();
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: mock.deviceId, platform: "android", kind: "emulator", allowWrite: true }],
      },
      backend: mock.backend,
    });

    // Drift submit button ID and text
    mock.setSubmitDrift("com.example.shop:id/btn_confirm_v2", "Confirm");

    const driftedFlow: MobileCuaFlowInput = {
      slug: "drift-flow",
      version: 1,
      title: "Drift Flow",
      platform: "android",
      appId: "com.example.shop",
      inputs: [],
      steps: [
        {
          id: "s_tap_search",
          op: "tap",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/btn_search" }],
        },
        {
          id: "s_tap_submit",
          op: "tap",
          locators: [
            { strategy: "resource_id", resourceId: "com.example.shop:id/btn_submit" },
            { strategy: "role_text", role: "button", text: "Submit" },
          ],
          timeoutMs: 150,
        },
      ],
      assertions: [],
    };

    const healRes = await bridge.runFlow({ deviceId: mock.deviceId, flow: driftedFlow });
    expect(healRes.status).toBe("needs_heal");
    expect(healRes.healContext?.failedStepIndex).toBe(1);
    expect(healRes.healContext?.failedStepId).toBe("s_tap_submit");
    expect(healRes.healContext?.triedLocators).toEqual([
      'resource_id("com.example.shop:id/btn_submit")',
      'role_text(button:"Submit")',
    ]);
    expect(healRes.healContext?.recoverySnapshot?.redactedPasswordCount).toBe(1);
    expect(JSON.stringify(healRes.healContext?.recoverySnapshot)).not.toContain("998877");
    expect(JSON.stringify(healRes.healContext?.recoverySnapshot)).toContain("btn_confirm_v2");

    // Hard security error #1: foreground appId mismatch throws APP_NOT_ALLOWLISTED (NOT needs_heal!)
    mock.setForegroundApp("com.other.app");
    await expect(bridge.runFlow({ deviceId: mock.deviceId, flow: driftedFlow })).rejects.toMatchObject(
      { code: "APP_NOT_ALLOWLISTED" },
    );

    // Hard security error #2: password manager foreground throws APP_DENYLISTED
    mock.setForegroundApp("com.onepassword.android");
    await expect(bridge.runFlow({ deviceId: mock.deviceId, flow: driftedFlow })).rejects.toMatchObject(
      { code: "APP_DENYLISTED" },
    );

    // Hard security error #3: read_value on password field throws PASSWORD_FIELD_BLOCKED
    mock.setForegroundApp("com.example.shop");
    const pwReadFlow: MobileCuaFlowInput = {
      slug: "pw-read",
      version: 1,
      title: "PW Read",
      platform: "android",
      inputs: [],
      steps: [
        {
          id: "s_read_pw",
          op: "read_value",
          locators: [{ strategy: "resource_id", resourceId: "com.example.shop:id/input_pin" }],
          saveAs: "pin",
        },
      ],
      assertions: [],
    };
    await expect(bridge.runFlow({ deviceId: mock.deviceId, flow: pwReadFlow })).rejects.toMatchObject(
      { code: "PASSWORD_FIELD_BLOCKED" },
    );

    // Hard lifecycle error #4: offline device throws DEVICE_OFFLINE
    mock.setDeviceState("offline");
    bridge.invalidateDeviceCache(mock.deviceId);
    await expect(bridge.runFlow({ deviceId: mock.deviceId, flow: driftedFlow })).rejects.toMatchObject(
      { code: "DEVICE_OFFLINE" },
    );

    await bridge.dispose();
  });

  it("enforces strict real-ack pacing (NEVER sends frame #2 before real ack(1)) and foreground password-manager cutoff", async () => {
    const mock = createMockMobileBackend();
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: mock.deviceId, platform: "android", kind: "emulator", allowWrite: true }],
      },
      backend: mock.backend,
    });

    const frames: MobileCuaStreamFrameEvent[] = [];
    const closedEvents: MobileCuaStreamClosedEvent[] = [];

    const started = await bridge.startStream(
      { streamId: "mstr_test_1", deviceId: mock.deviceId, maxFps: 15, format: "png" },
      {
        onFrame: (f) => frames.push(f),
        onClosed: (c) => closedEvents.push(c),
      },
    );
    expect(started.streamId).toBe("mstr_test_1");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.seq).toBe(1);

    // Wait 250ms WITHOUT sending ack(1): frame #2 MUST NEVER be fabricated!
    await new Promise((r) => setTimeout(r, 250));
    expect(frames).toHaveLength(1);

    // Wrong seq acks (e.g. seq=2 or seq=99) are strictly ignored
    expect(bridge.ackStream("mstr_test_1", 2)).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(frames).toHaveLength(1);

    // Real ack(seq=1) unlocks frame #2!
    expect(bridge.ackStream("mstr_test_1", 1)).toBe(true);
    // Duplicate ack(seq=1) is ignored
    expect(bridge.ackStream("mstr_test_1", 1)).toBe(false);

    await new Promise((r) => setTimeout(r, 120));
    expect(frames).toHaveLength(2);
    expect(frames[1]?.seq).toBe(2);

    // Switch foreground to password manager BEFORE ack(seq=2) -> must terminate with "app_denylisted" without emitting frame #3!
    mock.setForegroundApp("com.x8bit.bitwarden");
    expect(bridge.ackStream("mstr_test_1", 2)).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    expect(frames).toHaveLength(2);
    expect(closedEvents).toHaveLength(1);
    expect(closedEvents[0]?.reason).toBe("app_denylisted");
    expect(bridge.hasActiveStream("mstr_test_1")).toBe(false);

    await bridge.dispose();
  });

  it("keeps iOS logical-point coordinate normalization consistent when running swipe flows from located node bounds", async () => {
    const actionsLog: MobileCuaBackendActionPayload[] = [];
    const iosBackend: MobileCuaDriverBackend = {
      async probeCapabilities() {
        return {
          available: true,
          androidAvailable: false,
          iosAvailable: true,
          adbWireAvailable: false,
          simctlAvailable: true,
          devicectlAvailable: false,
          idbAvailable: true,
        };
      },
      async listDevices() {
        return [
          {
            deviceId: "IPHONE-17-FLOW",
            name: "iPhone 17",
            platform: "ios",
            kind: "simulator",
            state: "booted",
            driver: "ios_simctl",
          },
        ];
      },
      async getForegroundApp() {
        return "com.example.iosapp";
      },
      async captureTree() {
        return {
          driverUsed: "ios_idb",
          foregroundApp: "com.example.iosapp",
          screenSize: { width: 402, height: 874, density: 3 },
          iosTreeRaw: [
            {
              type: "Application",
              frame: { x: 0, y: 0, width: 402, height: 874 },
              enabled: true,
            },
            {
              type: "Cell",
              AXUniqueId: "feed_card_1",
              AXLabel: "Card One",
              frame: { x: 100, y: 600, width: 202, height: 80 },
              enabled: true,
            },
          ],
        };
      },
      async captureScreenshot() {
        return {
          driverUsed: "ios_simctl",
          foregroundApp: "com.example.iosapp",
          mimeType: "image/jpeg",
          data: PNG_1X1,
          screenSize: { width: 402, height: 874, density: 3 },
        };
      },
      async executeAction(payload) {
        actionsLog.push(payload);
        return { driverUsed: "ios_idb" };
      },
    };

    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [
          { deviceId: "IPHONE-17-FLOW", platform: "ios", kind: "simulator", allowWrite: true },
        ],
      },
      backend: iosBackend,
    });

    const flow: MobileCuaFlowInput = {
      slug: "ios-logical-swipe",
      version: 1,
      title: "iOS Logical Swipe",
      platform: "ios",
      appId: "com.example.iosapp",
      inputs: [],
      steps: [
        {
          id: "swipe_card",
          op: "swipe",
          locators: [{ strategy: "accessibility_id", accessibilityId: "feed_card_1" }],
          endPointNorm: { x: 0.5, y: 0.25 },
          durationMs: 300,
        },
      ],
      assertions: [],
    };

    const res = await bridge.runFlow({ deviceId: "IPHONE-17-FLOW", flow });
    expect(res.status).toBe("completed");
    expect(actionsLog).toHaveLength(1);
    // Start point center of { x: 100, y: 600, w: 202, h: 80 } is (201, 640); endPointNorm (0.5, 0.25) on 402x874 is (201, 219)
    expect(actionsLog[0]).toMatchObject({
      action: "swipe",
      x: 201,
      y: 640,
      endX: 201,
      endY: 219,
    });

    await bridge.dispose();
  });

  it("holds screen_norm_point fallback until semantic locators exhaust timeoutMs and forwards inlineImage on finalObserve='screenshot'", async () => {
    let snapshotCount = 0;
    let capturedInlineImage: boolean | undefined;
    let tappedRef: string | undefined;
    let tappedPoint: { x?: number; y?: number } | undefined;

    const backend: MobileCuaDriverBackend = {
      async probeCapabilities() {
        return {
          available: true,
          androidAvailable: true,
          iosAvailable: false,
          adbWireAvailable: true,
          simctlAvailable: false,
          devicectlAvailable: false,
          idbAvailable: false,
        };
      },
      async listDevices() {
        return [
          {
            deviceId: "emulator-5554",
            name: "Pixel Flow",
            platform: "android",
            kind: "emulator",
            transport: "emulator",
            state: "online",
            screenSize: { width: 1000, height: 2000 },
            foregroundApp: "com.example.shop",
            driver: "mock",
          },
        ];
      },
      async captureTree() {
        snapshotCount += 1;
        // Semantic button appears only on poll #2 (simulating render settle delay)
        const nodes: MobileCuaElementNode[] =
          snapshotCount >= 2
            ? [
                {
                  ref: "@raw1",
                  role: "button",
                  resourceId: "com.example.shop:id/btn_delayed",
                  text: "Continue",
                  bounds: { x: 100, y: 200, width: 200, height: 100 },
                  clickable: true,
                  interactive: true,
                },
              ]
            : [];
        return {
          driverUsed: "mock",
          foregroundApp: "com.example.shop",
          screenSize: { width: 1000, height: 2000 },
          nodes,
        };
      },
      async captureScreenshot(_dev, opts) {
        capturedInlineImage = opts.inlineImage;
        return {
          driverUsed: "mock",
          foregroundApp: "com.example.shop",
          mimeType: "image/png",
          data: PNG_1X1,
        };
      },
      async executeAction(payload) {
        tappedRef = payload.targetNode?.resourceId;
        tappedPoint = { x: payload.x, y: payload.y };
        return { driverUsed: "mock" };
      },
    };

    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
      backend,
    });

    const flow: MobileCuaFlowInput = {
      slug: "semantic-before-point",
      version: 1,
      title: "Semantic Before Point",
      platform: "android",
      inputs: [],
      steps: [
        {
          id: "tap_continue",
          op: "tap",
          timeoutMs: 600,
          locators: [
            { strategy: "resource_id", resourceId: "com.example.shop:id/btn_delayed" },
            { strategy: "screen_norm_point", pointNorm: { x: 0.9, y: 0.9 } },
          ],
        },
      ],
      assertions: [],
    };

    const res = await bridge.runFlow({
      deviceId: "emulator-5554",
      flow,
      finalObserve: "screenshot",
      inlineImage: true,
    });
    expect(res.status).toBe("completed");
    expect(snapshotCount).toBeGreaterThanOrEqual(2);
    expect(tappedRef).toBe("com.example.shop:id/btn_delayed");
    expect(tappedPoint).toEqual({ x: 200, y: 250 });
    expect(capturedInlineImage).toBe(true);

    // When semantic locator never appears before timeoutMs, runner falls back to screen_norm_point
    tappedRef = undefined;
    tappedPoint = undefined;
    const fallbackFlow: MobileCuaFlowInput = {
      slug: "point-fallback-after-timeout",
      version: 1,
      title: "Point Fallback After Timeout",
      platform: "android",
      inputs: [],
      steps: [
        {
          id: "tap_missing",
          op: "tap",
          timeoutMs: 180,
          locators: [
            { strategy: "resource_id", resourceId: "com.example.shop:id/never_exists" },
            { strategy: "screen_norm_point", pointNorm: { x: 0.5, y: 0.25 } },
          ],
        },
      ],
      assertions: [],
    };
    const fbRes = await bridge.runFlow({
      deviceId: "emulator-5554",
      flow: fallbackFlow,
      finalObserve: "none",
    });
    expect(fbRes.status).toBe("completed");
    expect(tappedRef).toBeUndefined();
    expect(tappedPoint).toEqual({ x: 500, y: 500 });

    await bridge.dispose();
  });
});
