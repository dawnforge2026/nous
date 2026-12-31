import { describe, expect, it } from "vitest";
import type { MobileCuaDeviceInfo, MobileCuaDriverKind, MobileCuaPlatform } from "@nous/protocol";
import {
  MobileCuaBridge,
  type MobileCuaBackendSnapshotPayload,
  type MobileCuaDriverBackend,
} from "./mobile-cua.js";

function createCountingMockBackend(devices: MobileCuaDeviceInfo[]) {
  let captureTreeCalls = 0;
  let actionCalls = 0;
  let layoutVersion = 1;

  const backend: MobileCuaDriverBackend = {
    async probeCapabilities() {
      return {
        available: true,
        androidAvailable: true,
        iosAvailable: false,
        harmonyAvailable: true,
        adbWireAvailable: true,
        simctlAvailable: false,
        devicectlAvailable: false,
        idbAvailable: false,
        hdcAvailable: true,
      };
    },
    async listDevices() {
      return devices.map((d) => ({ ...d }));
    },
    async captureTree(device): Promise<MobileCuaBackendSnapshotPayload> {
      captureTreeCalls += 1;
      const version = layoutVersion;
      return {
        driverUsed: device.driver,
        foregroundApp: device.foregroundApp ?? "com.example.demo",
        screenSize: device.screenSize ?? { width: 1080, height: 2400 },
        nodes: [
          {
            role: "button",
            resourceId: "com.example.demo:id/submit",
            text: `Submit v${version}`,
            clickable: true,
            enabled: true,
            bounds: { x: 100, y: 200, width: 200, height: 80 },
          },
          {
            role: "text",
            resourceId: "com.example.demo:id/status",
            text: `Status v${version}`,
            clickable: false,
            enabled: true,
            bounds: { x: 100, y: 400, width: 300, height: 60 },
          },
        ],
      };
    },
    async captureScreenshot(device) {
      return {
        driverUsed: device.driver,
        foregroundApp: device.foregroundApp ?? "com.example.demo",
        mimeType: "image/png",
        data: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
          "base64",
        ),
        screenSize: device.screenSize ?? { width: 1080, height: 2400 },
      };
    },
    async executeAction(payload) {
      actionCalls += 1;
      layoutVersion += 1;
      return { driverUsed: payload.device.driver, detail: "ok" };
    },
  };

  return {
    backend,
    getCaptureTreeCalls: () => captureTreeCalls,
    getActionCalls: () => actionCalls,
    bumpLayoutVersion: () => {
      layoutVersion += 1;
    },
  };
}

function makeDevice(
  deviceId: string,
  platform: MobileCuaPlatform,
  driver: MobileCuaDriverKind,
): MobileCuaDeviceInfo {
  return {
    deviceId,
    name: deviceId,
    platform,
    kind: "emulator",
    state: "online",
    driver,
    foregroundApp: "com.example.demo",
    screenSize: { width: 1080, height: 2400 },
  };
}

describe("MobileCuaBridge short-TTL snapshot cache & strict write invalidation", () => {
  it("serves consecutive snapshots from cache within TTL, uses 4000ms default for harmony_hdc vs 2500ms general, and expires after TTL", async () => {
    let clock = 10_000;
    const adbDevice = makeDevice("emulator-5554", "android", "adb_wire");
    const hdcDevice = makeDevice("127.0.0.1:5555", "harmony", "harmony_hdc");
    const mock = createCountingMockBackend([adbDevice, hdcDevice]);

    const bridge = new MobileCuaBridge({
      backend: mock.backend,
      now: () => clock,
      policy: {
        enabled: true,
        allowlistDevices: [
          { deviceId: adbDevice.deviceId, allowWrite: true },
          { deviceId: hdcDevice.deviceId, allowWrite: true },
        ],
      },
    });

    try {
      // 1. General driver (adb_wire): 2500ms default TTL
      const s1 = await bridge.snapshot({ deviceId: adbDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(1);

      clock += 2_000; // < 2500ms -> cache hit!
      const s2 = await bridge.snapshot({ deviceId: adbDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(1);
      expect(s2.snapshotId).toBe(s1.snapshotId);

      // Different filter / interactiveOnly / maxDepth uses distinct cache keys
      await bridge.snapshot({ deviceId: adbDevice.deviceId, interactiveOnly: false });
      expect(mock.getCaptureTreeCalls()).toBe(2);
      await bridge.snapshot({ deviceId: adbDevice.deviceId, filter: { role: "button" } });
      expect(mock.getCaptureTreeCalls()).toBe(3);
      // Repeating same filtered call hits cache
      await bridge.snapshot({ deviceId: adbDevice.deviceId, filter: { role: "button" } });
      expect(mock.getCaptureTreeCalls()).toBe(3);

      clock += 600; // total 2600ms >= 2500ms -> expired!
      const s3 = await bridge.snapshot({ deviceId: adbDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(4);
      expect(s3.snapshotId).not.toBe(s1.snapshotId);

      // 2. HarmonyOS hdc driver: 4000ms default TTL
      const h1 = await bridge.snapshot({ deviceId: hdcDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(5);

      clock += 3_500; // > 2500ms general, but < 4000ms harmony_hdc -> still cache hit!
      const h2 = await bridge.snapshot({ deviceId: hdcDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(5);
      expect(h2.snapshotId).toBe(h1.snapshotId);

      clock += 600; // total 4100ms >= 4000ms -> expired!
      const h3 = await bridge.snapshot({ deviceId: hdcDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(6);
      expect(h3.snapshotId).not.toBe(h1.snapshotId);
    } finally {
      await bridge.dispose();
    }
  });

  it("bypasses cache on refresh: true, delta: true, or snapshotCacheTtlMs: 0", async () => {
    let clock = 50_000;
    const hdcDevice = makeDevice("127.0.0.1:5555", "harmony", "harmony_hdc");
    const mock = createCountingMockBackend([hdcDevice]);

    const bridge = new MobileCuaBridge({
      backend: mock.backend,
      now: () => clock,
      policy: {
        enabled: true,
        allowlistDevices: [{ deviceId: hdcDevice.deviceId, allowWrite: true }],
      },
    });

    try {
      const s1 = await bridge.snapshot({ deviceId: hdcDevice.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(1);

      // refresh: true strictly bypasses cache
      mock.bumpLayoutVersion();
      const sRefresh = await bridge.snapshot({ deviceId: hdcDevice.deviceId, refresh: true });
      expect(mock.getCaptureTreeCalls()).toBe(2);
      expect(sRefresh.snapshotId).not.toBe(s1.snapshotId);
      expect(sRefresh.tree[0]?.text).toBe("Submit v2");

      // delta: true strictly bypasses cache
      mock.bumpLayoutVersion();
      const sDelta = await bridge.snapshot({ deviceId: hdcDevice.deviceId, delta: true });
      expect(mock.getCaptureTreeCalls()).toBe(3);
      expect(sDelta.diff).toBeDefined();
      expect(sDelta.tree[0]?.text).toBe("Submit v3");
    } finally {
      await bridge.dispose();
    }

    // snapshotCacheTtlMs: 0 disables snapshot cache completely
    const disabledMock = createCountingMockBackend([hdcDevice]);
    const disabledBridge = new MobileCuaBridge({
      backend: disabledMock.backend,
      snapshotCacheTtlMs: 0,
      now: () => clock,
      policy: {
        enabled: true,
        allowlistDevices: [{ deviceId: hdcDevice.deviceId, allowWrite: true }],
      },
    });
    try {
      await disabledBridge.snapshot({ deviceId: hdcDevice.deviceId });
      await disabledBridge.snapshot({ deviceId: hdcDevice.deviceId });
      expect(disabledMock.getCaptureTreeCalls()).toBe(2);
    } finally {
      await disabledBridge.dispose();
    }
  });

  it("strictly invalidates all cached snapshots for deviceId on action, script, and runFlow", async () => {
    let clock = 100_000;
    const devA = makeDevice("127.0.0.1:5555", "harmony", "harmony_hdc");
    const devB = makeDevice("emulator-5554", "android", "adb_wire");
    const mock = createCountingMockBackend([devA, devB]);

    const bridge = new MobileCuaBridge({
      backend: mock.backend,
      now: () => clock,
      policy: {
        enabled: true,
        allowlistDevices: [
          { deviceId: devA.deviceId, allowWrite: true },
          { deviceId: devB.deviceId, allowWrite: true },
        ],
      },
    });

    try {
      // Populate caches for devA (2 filter variants) and devB
      const a1 = await bridge.snapshot({ deviceId: devA.deviceId });
      await bridge.snapshot({ deviceId: devA.deviceId, interactiveOnly: false });
      const b1 = await bridge.snapshot({ deviceId: devB.deviceId });
      expect(mock.getCaptureTreeCalls()).toBe(3);

      // 1. Mutating action on devA invalidates ALL cached snapshots for devA, but NOT devB
      await bridge.action({ deviceId: devA.deviceId, action: "back" });
      const b2 = await bridge.snapshot({ deviceId: devB.deviceId });
      expect(b2.snapshotId).toBe(b1.snapshotId);
      expect(mock.getCaptureTreeCalls()).toBe(3);

      const a2 = await bridge.snapshot({ deviceId: devA.deviceId });
      expect(a2.snapshotId).not.toBe(a1.snapshotId);
      expect(mock.getCaptureTreeCalls()).toBe(4);
      // Other variant on devA was also invalidated!
      await bridge.snapshot({ deviceId: devA.deviceId, interactiveOnly: false });
      expect(mock.getCaptureTreeCalls()).toBe(5);

      // 2. Mutating script on devA invalidates devA cache immediately
      await bridge.script({
        deviceId: devA.deviceId,
        script: "await dev.back();",
        finalObserve: "none",
      });
      const a3 = await bridge.snapshot({ deviceId: devA.deviceId });
      expect(a3.snapshotId).not.toBe(a2.snapshotId);
      expect(mock.getCaptureTreeCalls()).toBe(6);

      // 3. Mutating runFlow on devA invalidates devA cache immediately
      await bridge.runFlow({
        deviceId: devA.deviceId,
        finalObserve: "none",
        flow: {
          slug: "test-back",
          version: 1,
          title: "Back Flow",
          platform: "any",
          inputs: [],
          steps: [{ id: "s1", op: "back", optional: false }],
          assertions: [],
        },
      });
      const a4 = await bridge.snapshot({ deviceId: devA.deviceId });
      expect(a4.snapshotId).not.toBe(a3.snapshotId);
      expect(mock.getCaptureTreeCalls()).toBe(7);
    } finally {
      await bridge.dispose();
    }
  });
});
