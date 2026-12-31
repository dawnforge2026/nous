import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSanitizedVisualSubprocessEnv,
  computeCropWindowNorm,
  cropNormToPixelRect,
  getCachedMacOsVisionOcrBinaryPath,
  groundVisualTarget,
  inspectVisualGroundingImage,
  matchLocalOcrQuery,
  normToLogicalPoint,
  parseTesseractListLangsOutput,
  parseTesseractTsvOutput,
  parseVlmGroundingOutput,
  probeLocalOcrCapabilities,
  projectCropBoxToFullFrame,
  projectCropPointToFullFrame,
  runMacOsVisionOcr,
  runTesseractLocalOcr,
  scrubVisualGroundingSecrets,
  selectTesseractLangArg,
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

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Builds a complete, decoder-valid solid-white RGB PNG (IHDR + zlib IDAT + IEND). */
function makeValidSolidPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height, 0xff);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowLen] = 0; // filter type None
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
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

  it("parses Tesseract TSV output with CJK + Latin line grouping, word retention, and confidence normalization", () => {
    const sampleTsv = [
      "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
      "1\t1\t0\t0\t0\t0\t0\t0\t1000\t2000\t-1\t",
      "4\t1\t1\t1\t1\t0\t100\t200\t300\t60\t-1\t",
      // Latin multi-word line: "Confirm Order"
      "5\t1\t1\t1\t1\t1\t100\t200\t140\t60\t96.5\tConfirm",
      "5\t1\t1\t1\t1\t2\t260\t200\t140\t60\t93.5\tOrder",
      // CJK per-character tokens on same line: "确 认 提 交" -> grouped as "确认提交"
      "5\t1\t2\t1\t1\t1\t200\t1000\t50\t80\t92\t确",
      "5\t1\t2\t1\t1\t2\t250\t1000\t50\t80\t94\t认",
      "5\t1\t2\t1\t1\t3\t300\t1000\t50\t80\t96\t提",
      "5\t1\t2\t1\t1\t4\t350\t1000\t50\t80\t90\t交",
      // Single-word line
      "5\t1\t3\t1\t1\t1\t500\t1500\t100\t50\t88\tSkip",
    ].join("\n");

    const boxes = parseTesseractTsvOutput(sampleTsv, { width: 1000, height: 2000 });

    // Line-level Latin box
    const latinLine = boxes.find((b) => b.text === "Confirm Order");
    expect(latinLine).toBeDefined();
    expect(latinLine?.boundingBoxNorm).toEqual({ x: 0.1, y: 0.1, width: 0.3, height: 0.03 });
    expect(latinLine?.confidence).toBeCloseTo(0.95, 3);

    // Individual Latin words retained
    expect(boxes.some((b) => b.text === "Confirm")).toBe(true);
    expect(boxes.some((b) => b.text === "Order")).toBe(true);

    // Line-level CJK phrase box joined without spurious spaces
    const cjkLine = boxes.find((b) => b.text === "确认提交");
    expect(cjkLine).toBeDefined();
    expect(cjkLine?.boundingBoxNorm).toEqual({ x: 0.2, y: 0.5, width: 0.2, height: 0.04 });
    expect(cjkLine?.confidence).toBeCloseTo(0.93, 3);

    // Both Latin and CJK queries match accurately via matchLocalOcrQuery
    const latinMatch = matchLocalOcrQuery(boxes, "Confirm Order button");
    expect(latinMatch?.matchedText).toBe("Confirm Order");
    expect(latinMatch?.pointNorm).toEqual({ x: 0.25, y: 0.115 });

    const cjkMatch = matchLocalOcrQuery(boxes, "确认提交");
    expect(cjkMatch?.matchedText).toBe("确认提交");
    expect(cjkMatch?.pointNorm).toEqual({ x: 0.3, y: 0.52 });

    const singleWordMatch = matchLocalOcrQuery(boxes, "Skip");
    expect(singleWordMatch?.matchedText).toBe("Skip");
  });

  it("probes Tesseract languages and selects chi_sim+eng > eng > default cleanly across Linux/Windows", async () => {
    expect(
      parseTesseractListLangsOutput(
        'List of available languages in "/usr/share/tesseract-ocr/5/tessdata/" (3):\nchi_sim\neng\nosd\n',
      ),
    ).toEqual(["chi_sim", "eng", "osd"]);
    expect(selectTesseractLangArg(["chi_sim", "eng", "osd"])).toBe("chi_sim+eng");
    expect(selectTesseractLangArg(["eng", "osd"])).toBe("eng");
    expect(selectTesseractLangArg(["fra"])).toBeNull();

    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const png = makeSyntheticPng(1000, 1000);
    const tsvReply = [
      "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
      "5\t1\t1\t1\t1\t1\t400\t450\t200\t100\t95\tDeploy",
    ].join("\n");

    const boxes = await runTesseractLocalOcr({
      data: png,
      mimeType: "image/png",
      imageSizePx: { width: 1000, height: 1000 },
      timeoutMs: 5_000,
      findOnPath: (bin) => (bin === "tesseract" ? "/usr/bin/tesseract" : null),
      runSubprocess: async (bin, args) => {
        calls.push({ bin, args });
        if (args[0] === "--list-langs") {
          return {
            code: 0,
            stdout: "List of available languages (2):\nchi_sim\neng\n",
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 0, stdout: tsvReply, stderr: "", timedOut: false };
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(["--list-langs"]);
    expect(calls[1]!.args).toContain("--psm");
    expect(calls[1]!.args).toContain("6");
    expect(calls[1]!.args).toContain("-l");
    expect(calls[1]!.args).toContain("chi_sim+eng");
    expect(calls[1]!.args[calls[1]!.args.length - 1]).toBe("tsv");
    expect(boxes).toHaveLength(1);
    expect(boxes![0]!.text).toBe("Deploy");

    // Linux & Windows groundVisualTarget succeed with backend: "local_ocr" and estimatedMicroUsd: 0
    for (const plat of ["linux", "win32"] as const) {
      let macCalled = false;
      const res = await groundVisualTarget(
        {
          imageBytes: png,
          mimeType: "image/png",
          request: {
            artifactId: `art_${plat}_ocr`,
            query: "Deploy button",
            logicalScreenSize: { width: 500, height: 500 },
            a11yNodeCount: 0,
            force: false,
            twoStageZoom: true,
          },
        },
        { enabled: true, preferLocalOcr: true },
        {
          platform: plat,
          macOsVisionOcrRunner: async () => {
            macCalled = true;
            return null;
          },
          tesseractOcrRunner: async () => boxes,
        },
      );
      expect(macCalled).toBe(false);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.backend).toBe("local_ocr");
        expect(res.estimatedMicroUsd).toBe(0);
        expect(res.pointNorm).toEqual({ x: 0.5, y: 0.5 });
        expect(res.pointLogical).toEqual({ x: 250, y: 250 });
      }
    }

    // On darwin, tries Apple Vision first and falls back to Tesseract when empty/null
    let darwinVisionTried = false;
    const darwinFallback = await groundVisualTarget(
      {
        imageBytes: png,
        mimeType: "image/png",
        request: {
          artifactId: "art_darwin_fallback",
          query: "Deploy",
          a11yNodeCount: 0,
          force: false,
          twoStageZoom: true,
        },
      },
      { enabled: true, preferLocalOcr: true },
      {
        platform: "darwin",
        macOsVisionOcrRunner: async () => {
          darwinVisionTried = true;
          return [];
        },
        tesseractOcrRunner: async () => boxes,
      },
    );
    expect(darwinVisionTried).toBe(true);
    expect(darwinFallback.ok).toBe(true);
    if (darwinFallback.ok) {
      expect(darwinFallback.backend).toBe("local_ocr");
      expect(darwinFallback.estimatedMicroUsd).toBe(0);
    }

    // probeLocalOcrCapabilities returns read-only capabilities with zero paths
    const caps = await probeLocalOcrCapabilities({
      platform: "linux",
      findOnPath: (b) => (b === "tesseract" ? "/usr/bin/tesseract" : null),
      runSubprocess: async () => ({
        code: 0,
        stdout: "List of available languages (2):\nchi_sim\neng\n",
        stderr: "",
        timedOut: false,
      }),
    });
    expect(caps).toEqual({
      darwinVision: false,
      tesseract: true,
      tesseractLangs: ["chi_sim", "eng"],
    });
    expect(JSON.stringify(caps)).not.toContain("/usr/bin");
  });

  it("compiles macOS Vision OCR helper once via swiftc -O into a deterministic cached binary and falls back to swift if swiftc is absent", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "nous-vg-swiftc-test-"));
    const png = makeSyntheticPng(800, 600);
    try {
      const invoked: Array<{ bin: string; args: readonly string[] }> = [];
      const mockVisionJson = JSON.stringify([
        { text: "Continue", confidence: 0.99, x: 0.25, y: 0.75, width: 0.5, height: 0.1 },
      ]);
      const fakeRun = async (bin: string, args: readonly string[]) => {
        invoked.push({ bin, args });
        if (bin === "/usr/bin/swiftc") {
          const outIdx = args.indexOf("-o");
          const outFile = args[outIdx + 1]!;
          writeFileSync(outFile, "#!/bin/sh\necho ok\n", "utf-8");
          if (process.platform !== "win32") chmodSync(outFile, 0o755);
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        return { code: 0, stdout: mockVisionJson, stderr: "", timedOut: false };
      };

      // Call 1: compiles with swiftc -O, installs cached binary, executes cached binary
      const r1 = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 5_000,
        platform: "darwin",
        cacheDir,
        findOnPath: (b) => (b === "swiftc" ? "/usr/bin/swiftc" : b === "swift" ? "/usr/bin/swift" : null),
        runSubprocess: fakeRun,
      });
      expect(r1).toHaveLength(1);
      expect(r1![0]!.text).toBe("Continue");
      const expectedBin = getCachedMacOsVisionOcrBinaryPath(cacheDir);
      expect(invoked.map((c) => c.bin)).toEqual(["/usr/bin/swiftc", expectedBin]);
      expect(invoked[0]!.args[0]).toBe("-O");

      // Call 2: reuses cached binary directly with ZERO swiftc re-invocation!
      invoked.length = 0;
      const r2 = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 5_000,
        platform: "darwin",
        cacheDir,
        findOnPath: (b) => (b === "swiftc" ? "/usr/bin/swiftc" : b === "swift" ? "/usr/bin/swift" : null),
        runSubprocess: fakeRun,
      });
      expect(r2).toHaveLength(1);
      expect(invoked.map((c) => c.bin)).toEqual([expectedBin]);

      // Call 3: empty cache dir + swiftc absent -> cleanly falls back to `swift <script> <image>`
      const fallbackCacheDir = mkdtempSync(join(tmpdir(), "nous-vg-swift-fb-"));
      try {
        invoked.length = 0;
        const r3 = await runMacOsVisionOcr({
          data: png,
          mimeType: "image/png",
          imageSizePx: { width: 800, height: 600 },
          timeoutMs: 5_000,
          platform: "darwin",
          cacheDir: fallbackCacheDir,
          findOnPath: (b) => (b === "swift" ? "/usr/bin/swift" : null),
          runSubprocess: fakeRun,
        });
        expect(r3).toHaveLength(1);
        expect(invoked).toHaveLength(1);
        expect(invoked[0]!.bin).toBe("/usr/bin/swift");
        expect(invoked[0]!.args[0]).toMatch(/vision-ocr\.swift$/);
      } finally {
        rmSync(fallbackCacheDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("strips stale or empty SDKROOT on darwin while preserving valid paths, non-darwin env, and stripping secrets", () => {
    const staleDarwin = buildSanitizedVisualSubprocessEnv(
      {
        PATH: "/usr/bin",
        SDKROOT: "/Library/Developer/CommandLineTools/SDKs/MacOSX14.5.sdk",
        OPENAI_API_KEY: "sk-should-not-leak",
        NOUS_API_TOKEN: "nous-secret-token",
      },
      { platform: "darwin", exists: () => false },
    );
    expect(staleDarwin.SDKROOT).toBeUndefined();
    expect(staleDarwin.OPENAI_API_KEY).toBeUndefined();
    expect(staleDarwin.NOUS_API_TOKEN).toBeUndefined();
    expect(staleDarwin.PATH).toBe("/usr/bin");

    const emptyDarwin = buildSanitizedVisualSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: "   " },
      { platform: "darwin", exists: () => true },
    );
    expect(emptyDarwin.SDKROOT).toBeUndefined();

    const validSdkPath = "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX15.2.sdk";
    const validDarwin = buildSanitizedVisualSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: validSdkPath },
      { platform: "darwin", exists: (p) => p === validSdkPath },
    );
    expect(validDarwin.SDKROOT).toBe(validSdkPath);

    const linuxEnv = buildSanitizedVisualSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: "/nonexistent/sdk" },
      { platform: "linux", exists: () => false },
    );
    expect(linuxEnv.SDKROOT).toBe("/nonexistent/sdk");
  });

  it("resolves macOS SDK via xcrun --sdk macosx and falls back cleanly to swiftc -O or xcrun swift", async () => {
    const png = makeSyntheticPng(800, 600);
    const mockSdkPath =
      "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX15.2.sdk";
    const mockVisionJson = JSON.stringify([
      { text: "确认提交", confidence: 0.98, x: 0.2, y: 0.7, width: 0.3, height: 0.08 },
    ]);

    // 1. Happy path: xcrun resolves SDK and compiles with `xcrun --sdk macosx swiftc -O -sdk <sdkPath>`
    const cacheDir1 = mkdtempSync(join(tmpdir(), "nous-vg-xcrun-ok-"));
    try {
      const invoked: Array<{ bin: string; args: readonly string[]; timeoutMs: number }> = [];
      const r1 = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 25_000,
        platform: "darwin",
        cacheDir: cacheDir1,
        findOnPath: (b) =>
          b === "xcrun"
            ? "/usr/bin/xcrun"
            : b === "swiftc"
              ? "/usr/bin/swiftc"
              : b === "swift"
                ? "/usr/bin/swift"
                : null,
        runSubprocess: async (bin, args, opts) => {
          invoked.push({ bin, args, timeoutMs: opts.timeoutMs });
          if (bin === "/usr/bin/xcrun" && args.includes("--show-sdk-path")) {
            return { code: 0, stdout: `${mockSdkPath}\n`, stderr: "", timedOut: false };
          }
          if (bin === "/usr/bin/xcrun" && args.includes("swiftc")) {
            const outFile = args[args.indexOf("-o") + 1]!;
            writeFileSync(outFile, "#!/bin/sh\necho ok\n", "utf-8");
            if (process.platform !== "win32") chmodSync(outFile, 0o755);
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: mockVisionJson, stderr: "", timedOut: false };
        },
      });
      expect(r1).toHaveLength(1);
      expect(r1![0]!.text).toBe("确认提交");
      const expectedBin = getCachedMacOsVisionOcrBinaryPath(cacheDir1);
      expect(invoked).toHaveLength(3);
      expect(invoked[0]).toMatchObject({
        bin: "/usr/bin/xcrun",
        args: ["--sdk", "macosx", "--show-sdk-path"],
      });
      expect(invoked[1]!.bin).toBe("/usr/bin/xcrun");
      expect(invoked[1]!.args.slice(0, 6)).toEqual([
        "--sdk",
        "macosx",
        "swiftc",
        "-O",
        "-sdk",
        mockSdkPath,
      ]);
      expect(invoked[2]!.bin).toBe(expectedBin);
      expect(invoked[2]!.timeoutMs).toBe(25_000);

      // Cached binary reuse skips xcrun entirely
      invoked.length = 0;
      const r1Cached = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 5_000,
        platform: "darwin",
        cacheDir: cacheDir1,
        findOnPath: (b) => (b === "xcrun" ? "/usr/bin/xcrun" : null),
        runSubprocess: async (bin, args, opts) => {
          invoked.push({ bin, args, timeoutMs: opts.timeoutMs });
          return { code: 0, stdout: mockVisionJson, stderr: "", timedOut: false };
        },
      });
      expect(r1Cached).toHaveLength(1);
      expect(invoked.map((c) => c.bin)).toEqual([expectedBin]);
      expect(invoked[0]!.timeoutMs).toBe(5_000);
    } finally {
      rmSync(cacheDir1, { recursive: true, force: true });
    }

    // 2. Fallback: xcrun fails -> gracefully falls back to `swiftc -O`
    const cacheDir2 = mkdtempSync(join(tmpdir(), "nous-vg-xcrun-fb-"));
    try {
      const invoked: Array<{ bin: string; args: readonly string[] }> = [];
      const r2 = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 5_000,
        platform: "darwin",
        cacheDir: cacheDir2,
        findOnPath: (b) =>
          b === "xcrun" ? "/usr/bin/xcrun" : b === "swiftc" ? "/usr/bin/swiftc" : null,
        runSubprocess: async (bin, args) => {
          invoked.push({ bin, args });
          if (bin === "/usr/bin/xcrun") {
            return { code: 72, stdout: "", stderr: "xcrun failed", timedOut: false };
          }
          if (bin === "/usr/bin/swiftc") {
            const outFile = args[args.indexOf("-o") + 1]!;
            writeFileSync(outFile, "#!/bin/sh\necho ok\n", "utf-8");
            if (process.platform !== "win32") chmodSync(outFile, 0o755);
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: mockVisionJson, stderr: "", timedOut: false };
        },
      });
      expect(r2).toHaveLength(1);
      const expectedBin2 = getCachedMacOsVisionOcrBinaryPath(cacheDir2);
      expect(invoked.map((c) => c.bin)).toEqual([
        "/usr/bin/xcrun",
        "/usr/bin/xcrun",
        "/usr/bin/swiftc",
        expectedBin2,
      ]);
      expect(invoked[2]!.args[0]).toBe("-O");
    } finally {
      rmSync(cacheDir2, { recursive: true, force: true });
    }

    // 3. Fallback: xcrun swiftc fails and swiftc absent -> falls back to `xcrun --sdk macosx swift -sdk <sdkPath>`
    const cacheDir3 = mkdtempSync(join(tmpdir(), "nous-vg-xcrun-swift-"));
    try {
      const invoked: Array<{ bin: string; args: readonly string[] }> = [];
      const r3 = await runMacOsVisionOcr({
        data: png,
        mimeType: "image/png",
        imageSizePx: { width: 800, height: 600 },
        timeoutMs: 5_000,
        platform: "darwin",
        cacheDir: cacheDir3,
        findOnPath: (b) =>
          b === "xcrun" ? "/usr/bin/xcrun" : b === "swift" ? "/usr/bin/swift" : null,
        runSubprocess: async (bin, args) => {
          invoked.push({ bin, args });
          if (bin === "/usr/bin/xcrun" && args.includes("--show-sdk-path")) {
            return { code: 0, stdout: `${mockSdkPath}\n`, stderr: "", timedOut: false };
          }
          if (bin === "/usr/bin/xcrun" && args.includes("swiftc")) {
            return { code: 1, stdout: "", stderr: "compile error", timedOut: false };
          }
          return { code: 0, stdout: mockVisionJson, stderr: "", timedOut: false };
        },
      });
      expect(r3).toHaveLength(1);
      expect(invoked).toHaveLength(3);
      expect(invoked[2]!.bin).toBe("/usr/bin/xcrun");
      expect(invoked[2]!.args.slice(0, 5)).toEqual([
        "--sdk",
        "macosx",
        "swift",
        "-sdk",
        mockSdkPath,
      ]);
    } finally {
      rmSync(cacheDir3, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "compiles and executes real macOS Apple Vision OCR binary and reuses cached binary even with stale SDKROOT",
    async () => {
      const cacheDir = mkdtempSync(join(tmpdir(), "nous-vg-macos-real-"));
      const prevSdkRoot = process.env.SDKROOT;
      process.env.SDKROOT = "/nonexistent/nous-stale-sdk/MacOSX99.9.sdk";
      try {
        const png = makeValidSolidPng(240, 80);
        const cachedBin = getCachedMacOsVisionOcrBinaryPath(cacheDir);

        const first = await runMacOsVisionOcr({
          data: png,
          mimeType: "image/png",
          imageSizePx: { width: 240, height: 80 },
          timeoutMs: 30_000,
          cacheDir,
        });
        expect(Array.isArray(first)).toBe(true);
        expect(existsSync(cachedBin)).toBe(true);
        const firstStat = statSync(cachedBin);

        const second = await runMacOsVisionOcr({
          data: png,
          mimeType: "image/png",
          imageSizePx: { width: 240, height: 80 },
          timeoutMs: 30_000,
          cacheDir,
        });
        expect(Array.isArray(second)).toBe(true);
        const secondStat = statSync(cachedBin);
        expect(secondStat.ino).toBe(firstStat.ino);
        expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
      } finally {
        if (prevSdkRoot === undefined) {
          delete process.env.SDKROOT;
        } else {
          process.env.SDKROOT = prevSdkRoot;
        }
        rmSync(cacheDir, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
