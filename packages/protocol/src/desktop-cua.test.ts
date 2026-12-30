import { describe, expect, it } from "vitest";
import {
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DesktopCuaCropSchema,
  DesktopCuaErrorCodeSchema,
  DesktopCuaHelperMethodSchema,
  DesktopCuaInputMonitorParamsSchema,
  DesktopCuaInputMonitorResultSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaScriptResultSchema,
} from "./desktop-cua.js";

describe("Desktop CUA Protocol Enhancements (crop, preemption, fullscreen, script ergonomics)", () => {
  it("registers HUMAN_INPUT_PREEMPTED (-32020) and WINDOW_FULLSCREEN (-32021)", () => {
    expect(DesktopCuaErrorCodeSchema.parse("HUMAN_INPUT_PREEMPTED")).toBe("HUMAN_INPUT_PREEMPTED");
    expect(DesktopCuaErrorCodeSchema.parse("WINDOW_FULLSCREEN")).toBe("WINDOW_FULLSCREEN");
    expect(DESKTOP_CUA_JSONRPC_ERROR_CODES.HUMAN_INPUT_PREEMPTED).toBe(-32020);
    expect(DESKTOP_CUA_JSONRPC_ERROR_CODES.WINDOW_FULLSCREEN).toBe(-32021);
    expect(DesktopCuaHelperMethodSchema.parse("input_monitor")).toBe("input_monitor");
  });

  it("validates DesktopCuaCropSchema and screenshot crop/cropBoundsLogical contracts", () => {
    const normCrop = DesktopCuaCropSchema.parse({
      x: 0.25,
      y: 0.1,
      width: 0.5,
      height: 0.4,
      space: "window_norm",
    });
    expect(normCrop.space).toBe("window_norm");

    const pxCrop = DesktopCuaCropSchema.parse({
      x: 100,
      y: 50,
      width: 300,
      height: 200,
      space: "image_px",
      screenshotId: "shot_0001",
    });
    expect(pxCrop.screenshotId).toBe("shot_0001");

    expect(() =>
      DesktopCuaCropSchema.parse({ x: 0, y: 0, width: 0, height: 10, space: "image_px" }),
    ).toThrow();
    expect(() =>
      DesktopCuaCropSchema.parse({ x: 0, y: 0, width: 10, height: -1, space: "window_norm" }),
    ).toThrow();

    const params = DesktopCuaScreenshotParamsSchema.parse({
      windowId: "win_1",
      crop: normCrop,
      inlineImage: true,
    });
    expect(params.crop).toEqual(normCrop);
    expect(params.inlineImage).toBe(true);

    const result = DesktopCuaScreenshotResultSchema.parse({
      screenshotId: "shot_0002",
      windowId: "win_1",
      app: { appId: "com.example.app", pid: 42 },
      mimeType: "image/jpeg",
      base64: "AAAA",
      byteSize: 3,
      imageSizePx: { width: 400, height: 240 },
      windowBoundsLogical: { x: 100, y: 50, width: 800, height: 600 },
      cropBoundsLogical: { x: 300, y: 110, width: 400, height: 240 },
      dpiScale: 2,
      redactedRegionsCount: 1,
    });
    expect(result.cropBoundsLogical).toEqual({ x: 300, y: 110, width: 400, height: 240 });
  });

  it("validates DesktopCuaInputMonitorParamsSchema and DesktopCuaInputMonitorResultSchema", () => {
    expect(DesktopCuaInputMonitorParamsSchema.parse({ action: "arm", deadbandPx: 14 })).toEqual({
      action: "arm",
      deadbandPx: 14,
    });
    expect(
      DesktopCuaInputMonitorResultSchema.parse({
        supported: true,
        armed: true,
        preempted: true,
        reason: "escape_key",
        timestampMs: 1700000000000,
      }),
    ).toEqual({
      supported: true,
      armed: true,
      preempted: true,
      reason: "escape_key",
      timestampMs: 1700000000000,
    });
  });

  it("validates script keyframes (max 3) and structured partial-failure fields", () => {
    const sampleShot = {
      screenshotId: "shot_k",
      windowId: "win_1",
      app: { appId: "com.example.app", pid: 10 },
      mimeType: "image/jpeg" as const,
      base64: "AAAA",
      byteSize: 3,
      imageSizePx: { width: 320, height: 200 },
      windowBoundsLogical: { x: 0, y: 0, width: 800, height: 600 },
      dpiScale: 1,
      redactedRegionsCount: 0,
    };

    const partialFail = DesktopCuaScriptResultSchema.parse({
      ok: false,
      windowId: "win_1",
      app: { appId: "com.example.app", pid: 10 },
      error: "ASSERTION_FAILED: Expected Save badge",
      failedOp: "assert",
      logs: ["step 1 done"],
      stateSummary: {
        windowId: "win_1",
        appId: "com.example.app",
        opsExecuted: 3,
        helperCalls: 4,
        durationMs: 120,
      },
      keyframes: [
        { label: "before", screenshot: sampleShot },
        { label: "mid", screenshot: sampleShot },
        { label: "after", screenshot: sampleShot },
      ],
      recoverySnapshot: {
        snapshotId: "snap_rec",
        windowId: "win_1",
        app: { appId: "com.example.app", pid: 10 },
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        dpiScale: 1,
        tree: [],
        redactedPasswordCount: 0,
        nodeCount: 0,
      },
    });
    expect(partialFail.ok).toBe(false);
    expect(partialFail.keyframes).toHaveLength(3);
    expect(partialFail.recoverySnapshot?.snapshotId).toBe("snap_rec");

    // 4 keyframes rejected by schema cap
    expect(() =>
      DesktopCuaScriptResultSchema.parse({
        ...partialFail,
        keyframes: [
          { screenshot: sampleShot },
          { screenshot: sampleShot },
          { screenshot: sampleShot },
          { screenshot: sampleShot },
        ],
      }),
    ).toThrow();
  });
});
