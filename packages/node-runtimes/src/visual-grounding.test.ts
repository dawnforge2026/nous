import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeCropWindowNorm,
  cropNormToPixelRect,
  groundVisualTarget,
  inspectVisualGroundingImage,
  matchLocalOcrQuery,
  normToLogicalPoint,
  parseVlmGroundingOutput,
  projectCropBoxToFullFrame,
  projectCropPointToFullFrame,
  scrubVisualGroundingSecrets,
  type VisualGroundingPixelRect,
} from "./visual-grounding.js";

/** Builds a minimal valid PNG buffer with arbitrary declared pixel dimensions in IHDR. */
function makeSyntheticPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // RGB
  return buf;
}

describe("System 1 Visual Grounding Engine", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  async function startMockVlmServer(
    handler: (
      reqIndex: number,
      body: Record<string, unknown>,
      headers: Record<string, string | string[] | undefined>,
    ) => Promise<{ status?: number; body: unknown; delayMs?: number }>,
  ): Promise<{ baseUrl: string; getCallCount: () => number; authHeaders: string[] }> {
    let callCount = 0;
    const authHeaders: string[] = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", async () => {
        const idx = callCount++;
        if (typeof req.headers.authorization === "string") {
          authHeaders.push(req.headers.authorization);
        }
        const parsed = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const reply = await handler(idx, parsed, req.headers);
        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise((r) => setTimeout(r, reply.delayMs));
        }
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
      });
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    return {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      getCallCount: () => callCount,
      authHeaders,
    };
  }

  it("computes exact 2-stage crop-zoom projection math across interior and edge regions", () => {
    // 1. Interior target on 1000x2000 physical image with 500x1000 logical screen (2x Retina)
    const stage1Center = { x: 0.5, y: 0.8 };
    const cropNorm = computeCropWindowNorm(stage1Center, 0.35);
    expect(cropNorm).toEqual({ x: 0.325, y: 0.625, width: 0.35, height: 0.35 });

    const { rectPx, actualCropNorm } = cropNormToPixelRect(cropNorm, {
      width: 1000,
      height: 2000,
    });
    expect(rectPx).toEqual({ x: 325, y: 1250, width: 350, height: 700 });
    expect(actualCropNorm).toEqual({ x: 0.325, y: 0.625, width: 0.35, height: 0.35 });

    // Stage 2 detects target at (0.60, 0.40) inside the crop
    // Expected full-frame: x = 0.325 + 0.60 * 0.35 = 0.535, y = 0.625 + 0.40 * 0.35 = 0.765
    const fullPoint = projectCropPointToFullFrame({ x: 0.6, y: 0.4 }, actualCropNorm);
    expect(fullPoint).toEqual({ x: 0.535, y: 0.765 });

    const logical = normToLogicalPoint(fullPoint, { width: 500, height: 1000 });
    expect(logical).toEqual({ x: 267.5, y: 765 });

    const fullBox = projectCropBoxToFullFrame(
      { x: 0.2, y: 0.2, width: 0.4, height: 0.2 },
      actualCropNorm,
    );
    expect(fullBox).toEqual({
      x: 0.395,
      y: 0.695,
      width: 0.14,
      height: 0.07,
    });

    // 2. Corner clamping keeps exact 0.35 window without overflowing [0, 1]
    const cornerCrop = computeCropWindowNorm({ x: 0.96, y: 0.02 }, 0.35);
    expect(cornerCrop).toEqual({ x: 0.65, y: 0, width: 0.35, height: 0.35 });
  });

  it("short-circuits VLM via zero-cost local OCR fast-path with estimatedMicroUsd: 0", async () => {
    const mock = await startMockVlmServer(async () => ({
      body: {
        choices: [{ message: { content: '{"found":true,"x_norm":0.1,"y_norm":0.1,"confidence":0.9}' } }],
      },
    }));

    const png = makeSyntheticPng(1206, 2622); // 3x iPhone logical 402x874
    const res = await groundVisualTarget(
      {
        imageBytes: png,
        mimeType: "image/png",
        request: {
          artifactId: "art_ocr_fastpath",
          query: "Submit button",
          logicalScreenSize: { width: 402, height: 874 },
          a11yNodeCount: 2,
          force: false,
          twoStageZoom: true,
        },
      },
      {
        enabled: true,
        baseUrl: mock.baseUrl,
        model: "Holo1.5-7B",
        preferLocalOcr: true,
      },
      {
        localOcrRunner: async () => [
          {
            text: "Cancel",
            confidence: 0.99,
            boundingBoxNorm: { x: 0.1, y: 0.8, width: 0.2, height: 0.06 },
          },
          {
            text: "Submit",
            confidence: 0.98,
            boundingBoxNorm: { x: 0.5, y: 0.8, width: 0.4, height: 0.1 },
          },
        ],
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.backend).toBe("local_ocr");
    expect(res.estimatedMicroUsd).toBe(0);
    expect(res.untrustedVisualHint).toBe(true);
    expect(res.matchedText).toBe("Submit");
    expect(res.pointNorm).toEqual({ x: 0.7, y: 0.85 });
    expect(res.pointLogical).toEqual({ x: 281.4, y: 742.9 });
    // VLM must NEVER be called when local OCR succeeds
    expect(mock.getCallCount()).toBe(0);
  });

  it("executes 2-stage crop-zoom against loopback OpenAI-compatible VLM and projects coordinates accurately", async () => {
    const croppedRects: VisualGroundingPixelRect[] = [];
    const secretApiKey = "vg_secret_token_99999_never_leak";
    const mock = await startMockVlmServer(async (idx) => {
      if (idx === 0) {
        // Stage 1 coarse estimate on full frame: (0.50, 0.80)
        return {
          body: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    found: true,
                    x_norm: 0.5,
                    y_norm: 0.8,
                    confidence: 0.82,
                    label: "Red Submit button",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 900, completion_tokens: 40 },
          },
        };
      }
      // Stage 2 refined estimate inside 35% crop window [0.325..0.675] x [0.625..0.975]:
      // (0.60, 0.40) -> full frame (0.535, 0.765) -> logical 400x800 => (214, 612)
      return {
        body: {
          choices: [
            {
              message: {
                content:
                  '```json\n{"found":true,"x_norm":0.6,"y_norm":0.4,"bbox_norm":{"x":0.4,"y":0.3,"width":0.4,"height":0.2},"confidence":0.95,"label":"Red Submit button"}\n```',
              },
            },
          ],
          usage: { prompt_tokens: 600, completion_tokens: 45 },
        },
      };
    });

    const png = makeSyntheticPng(1000, 2000);
    const res = await groundVisualTarget(
      {
        imageBytes: png,
        mimeType: "image/png",
        request: {
          artifactId: "art_twostage_01",
          query: "Red Submit button",
          logicalScreenSize: { width: 400, height: 800 },
          a11yNodeCount: 0,
          force: false,
          twoStageZoom: true,
        },
      },
      {
        enabled: true,
        baseUrl: mock.baseUrl,
        model: "UI-TARS-1.5-7B",
        apiKeyEnvVar: "TEST_VG_KEY",
        preferLocalOcr: true,
        enableTwoStageCropZoom: true,
        maxMicroUsdPerCall: 5_000,
      },
      {
        credentials: { TEST_VG_KEY: secretApiKey },
        localOcrRunner: async () => [], // no text match -> fall through to VLM
        imageCropper: async ({ rectPx }) => {
          croppedRects.push(rectPx);
          return { data: makeSyntheticPng(rectPx.width, rectPx.height), mimeType: "image/png" };
        },
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.backend).toBe("vlm_two_stage_crop_zoom");
    expect(res.untrustedVisualHint).toBe(true);
    expect(res.pointNorm).toEqual({ x: 0.535, y: 0.765 });
    expect(res.pointLogical).toEqual({ x: 214, y: 612 });
    expect(res.stage1PointNorm).toEqual({ x: 0.5, y: 0.8 });
    expect(res.stage2CropBoxNorm).toEqual({ x: 0.325, y: 0.625, width: 0.35, height: 0.35 });
    expect(res.confidence).toBe(0.95);
    expect(res.estimatedMicroUsd).toBeGreaterThan(0);
    expect(res.estimatedMicroUsd).toBeLessThanOrEqual(5_000);
    expect(croppedRects).toEqual([{ x: 325, y: 1250, width: 350, height: 700 }]);
    expect(mock.getCallCount()).toBe(2);
    expect(mock.authHeaders).toEqual([`Bearer ${secretApiKey}`, `Bearer ${secretApiKey}`]);
    expect(JSON.stringify(res)).not.toContain(secretApiKey);
  });

  it("fails closed when disabled, when A11y has >=4 nodes without force, when budget exceeded, or on malformed/low-confidence VLM output", async () => {
    const png = makeSyntheticPng(800, 600);

    // 1. Disabled by default
    const disabled = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_disabled", query: "Submit", force: false, twoStageZoom: true },
      },
      { enabled: false },
    );
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) {
      expect(disabled.errorCode).toBe("VISUAL_GROUNDING_DISABLED");
      expect(disabled.untrustedVisualHint).toBe(true);
    }

    // 2. Gated when a11yNodeCount >= 4 and force=false
    const gated = await groundVisualTarget(
      {
        imageBytes: png,
        request: {
          artifactId: "art_gated",
          query: "Submit",
          a11yNodeCount: 12,
          force: false,
          twoStageZoom: true,
        },
      },
      { enabled: true },
    );
    expect(gated.ok).toBe(false);
    if (!gated.ok) {
      expect(gated.errorCode).toBe("VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT");
      expect(gated.estimatedMicroUsd).toBe(0);
    }

    // 3. Budget exceeded before/after VLM
    const expensiveMock = await startMockVlmServer(async () => ({
      body: {
        choices: [{ message: { content: '{"found":true,"x_norm":0.5,"y_norm":0.5,"confidence":0.9}' } }],
        usage: { prompt_tokens: 50_000, completion_tokens: 500 },
      },
    }));
    const budgetFail = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_budget", query: "Submit", force: true, twoStageZoom: false },
      },
      {
        enabled: true,
        baseUrl: expensiveMock.baseUrl,
        model: "Qwen-VL",
        preferLocalOcr: false,
        maxMicroUsdPerCall: 500,
      },
    );
    expect(budgetFail.ok).toBe(false);
    if (!budgetFail.ok) {
      expect(budgetFail.errorCode).toBe("VISUAL_GROUNDING_BUDGET_EXCEEDED");
    }

    // 4. Low confidence fails closed
    const lowConfMock = await startMockVlmServer(async () => ({
      body: {
        choices: [{ message: { content: '{"found":true,"x_norm":0.5,"y_norm":0.5,"confidence":0.12}' } }],
      },
    }));
    const lowConf = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_lowconf", query: "Submit", force: true, twoStageZoom: false },
      },
      {
        enabled: true,
        baseUrl: lowConfMock.baseUrl,
        model: "Qwen-VL",
        preferLocalOcr: false,
        minConfidence: 0.4,
      },
    );
    expect(lowConf.ok).toBe(false);
    if (!lowConf.ok) {
      expect(lowConf.errorCode).toBe("VISUAL_GROUNDING_LOW_CONFIDENCE");
    }

    // 5. Malformed output fails closed
    const badJsonMock = await startMockVlmServer(async () => ({
      body: {
        choices: [{ message: { content: "I think it is near the top right corner!" } }],
      },
    }));
    const malformed = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_badjson", query: "Submit", force: true, twoStageZoom: false },
      },
      {
        enabled: true,
        baseUrl: badJsonMock.baseUrl,
        model: "Qwen-VL",
        preferLocalOcr: false,
      },
    );
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.errorCode).toBe("VISUAL_GROUNDING_MALFORMED_RESPONSE");
    }
  });

  it("enforces timeoutMs and redacts secrets & base64 from upstream errors", async () => {
    const png = makeSyntheticPng(800, 600);
    const leakedKey = "my_top_secret_vlm_key_12345";

    const errMock = await startMockVlmServer(async () => ({
      status: 500,
      body: `Upstream error for Bearer ${leakedKey} with data:image/png;base64,iVBORw0KGgoAAA`,
    }));
    const errRes = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_err", query: "Submit", force: true, twoStageZoom: false },
      },
      {
        enabled: true,
        baseUrl: errMock.baseUrl,
        model: "Holo1.5-7B",
        apiKeyEnvVar: "TEST_LEAK_KEY",
        preferLocalOcr: false,
      },
      { credentials: { TEST_LEAK_KEY: leakedKey } },
    );
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.errorCode).toBe("VISUAL_GROUNDING_UPSTREAM_ERROR");
      expect(errRes.error).not.toContain(leakedKey);
      expect(errRes.error).not.toContain("iVBORw0KGgo");
      expect(errRes.error).toContain("[REDACTED_SECRET]");
      expect(errRes.error).toContain("[REDACTED_IMAGE_DATA]");
    }

    const slowMock = await startMockVlmServer(async () => ({
      delayMs: 1_500,
      body: { choices: [{ message: { content: '{"found":false,"confidence":0}' } }] },
    }));
    const timeoutRes = await groundVisualTarget(
      {
        imageBytes: png,
        request: { artifactId: "art_timeout", query: "Submit", force: true, twoStageZoom: false },
      },
      {
        enabled: true,
        baseUrl: slowMock.baseUrl,
        model: "Holo1.5-7B",
        preferLocalOcr: false,
        timeoutMs: 500,
      },
    );
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.errorCode).toBe("VISUAL_GROUNDING_TIMEOUT");
    }

    // Helpers smoke checks
    expect(inspectVisualGroundingImage(png)).toEqual({
      mimeType: "image/png",
      sizePx: { width: 800, height: 600 },
    });
    expect(inspectVisualGroundingImage(Buffer.from("not-an-image"))).toBeNull();
    expect(parseVlmGroundingOutput('{"found":true,"x_norm":1.5,"y_norm":0.2,"confidence":0.9}').ok).toBe(
      false,
    );
    expect(matchLocalOcrQuery([], "Submit")).toBeNull();
    expect(scrubVisualGroundingSecrets(`Bearer ${leakedKey}`, [leakedKey])).not.toContain(
      leakedKey,
    );
  });
});
