import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateVisualGroundingBaseUrl,
  VISUAL_GROUNDING_MAX_IMAGE_BYTES,
  VisualGroundingConfigSchema,
  type VisualGroundingConfig,
  type VisualGroundingConfigInput,
  type VisualGroundingCropHint,
  type VisualGroundingErrorCode,
  type VisualGroundingErrorResult,
  type VisualGroundingLocalOcrCapabilities,
  type VisualGroundingLogicalSize,
  type VisualGroundingNormBox,
  type VisualGroundingNormPoint,
  type VisualGroundingPoint,
  type VisualGroundingRequest,
  type VisualGroundingResponse,
  type VisualGroundingResult,
  type VisualGroundingSizePx,
} from "@nous/protocol";
import {
  findExecutableOnPath,
  killProcessTree,
  sanitizeSubprocessEnv,
} from "./platform/process-tree.js";

export type VisualGroundingImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export const DEFAULT_TWO_STAGE_CROP_WINDOW_FRACTION = 0.35;
const MIN_TWO_STAGE_IMAGE_DIMENSION_PX = 200;
const MIN_TWO_STAGE_REMAINING_MS = 1_200;
const MAX_SUBPROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface VisualGroundingPixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LocalOcrBox {
  text: string;
  /** Top-left normalized bounding box in [0, 1] x [0, 1]. */
  boundingBoxNorm: VisualGroundingNormBox;
  confidence: number;
}

export type LocalOcrRunner = (input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  imageSizePx: VisualGroundingSizePx;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<LocalOcrBox[] | null>;

export type VisualGroundingImageCompactor = (input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<{ data: Buffer; mimeType: VisualGroundingImageMimeType } | null>;

export type VisualGroundingImageCropper = (input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  rectPx: VisualGroundingPixelRect;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<{ data: Buffer; mimeType: VisualGroundingImageMimeType } | null>;

export interface VisualGroundingEngineDeps {
  fetchImpl?: typeof fetch;
  credentials?: Record<string, string | undefined>;
  localOcrRunner?: LocalOcrRunner;
  macOsVisionOcrRunner?: LocalOcrRunner;
  tesseractOcrRunner?: LocalOcrRunner;
  imageCompactor?: VisualGroundingImageCompactor;
  imageCropper?: VisualGroundingImageCropper;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export type VisualSubprocessRunner = (
  bin: string,
  args: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
) => Promise<SubprocessResult>;

export interface GroundVisualTargetInput {
  imageBytes: Buffer;
  mimeType?: string;
  request: VisualGroundingRequest;
}

export interface SubprocessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Pure-TS zero-dependency PNG / JPEG / WebP header & dimension inspector.
 */
export function inspectVisualGroundingImage(
  data: Buffer,
  hintMimeType?: string,
): { mimeType: VisualGroundingImageMimeType; sizePx: VisualGroundingSizePx } | null {
  if (!Buffer.isBuffer(data) || data.byteLength < 12) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    data.byteLength >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { mimeType: "image/png", sizePx: { width, height } };
    }
    return null;
  }

  // JPEG: FF D8 ... SOF0/SOF1/SOF2
  if (data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < data.byteLength) {
      if (data[offset] !== 0xff) break;
      while (offset < data.byteLength && data[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= data.byteLength) break;
      const marker = data[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > data.byteLength) break;
      const segLen = data.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > data.byteLength) break;
      if (
        (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) &&
        offset + 7 <= data.byteLength
      ) {
        const height = data.readUInt16BE(offset + 3);
        const width = data.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { mimeType: "image/jpeg", sizePx: { width, height } };
        }
      }
      offset += segLen;
    }
    return null;
  }

  // WebP: RIFF....WEBP
  if (
    data.byteLength >= 30 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = data.toString("ascii", 12, 16);
    if (chunk === "VP8X" && data.byteLength >= 30) {
      const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
      const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
      if (width > 0 && height > 0) {
        return { mimeType: "image/webp", sizePx: { width, height } };
      }
    } else if (chunk === "VP8 " && data.byteLength >= 30) {
      const width = data.readUInt16LE(26) & 0x3fff;
      const height = data.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { mimeType: "image/webp", sizePx: { width, height } };
      }
    } else if (chunk === "VP8L" && data.byteLength >= 25) {
      const b0 = data[21]!;
      const b1 = data[22]!;
      const b2 = data[23]!;
      const b3 = data[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) {
        return { mimeType: "image/webp", sizePx: { width, height } };
      }
    }
    return null;
  }

  void hintMimeType;
  return null;
}

/**
 * Computes a bounded normalized Stage-2 crop ROI around `centerNorm`, preserving window size
 * cleanly near screen edges while staying strictly within `[0, 1] x [0, 1]`.
 */
export function computeCropWindowNorm(
  centerNorm: VisualGroundingNormPoint,
  windowFraction = DEFAULT_TWO_STAGE_CROP_WINDOW_FRACTION,
  minSize = 0.15,
): VisualGroundingNormBox {
  const size = clamp(windowFraction, minSize, 1);
  const x = clamp(centerNorm.x - size / 2, 0, 1 - size);
  const y = clamp(centerNorm.y - size / 2, 0, 1 - size);
  return {
    x: round4(x),
    y: round4(y),
    width: round4(size),
    height: round4(size),
  };
}

/**
 * Converts a normalized ROI to an exact integer pixel rectangle and returns the realized
 * normalized ROI after integer pixel snapping for exact sub-pixel projection back to full frame.
 */
export function cropNormToPixelRect(
  cropNorm: VisualGroundingNormBox,
  imageSizePx: VisualGroundingSizePx,
): { rectPx: VisualGroundingPixelRect; actualCropNorm: VisualGroundingNormBox } {
  const imgW = Math.max(1, Math.trunc(imageSizePx.width));
  const imgH = Math.max(1, Math.trunc(imageSizePx.height));

  const x = clamp(Math.floor(cropNorm.x * imgW), 0, imgW - 1);
  const y = clamp(Math.floor(cropNorm.y * imgH), 0, imgH - 1);
  const rawRight = clamp(Math.round((cropNorm.x + cropNorm.width) * imgW), x + 1, imgW);
  const rawBottom = clamp(Math.round((cropNorm.y + cropNorm.height) * imgH), y + 1, imgH);
  const width = Math.max(1, rawRight - x);
  const height = Math.max(1, rawBottom - y);

  return {
    rectPx: { x, y, width, height },
    actualCropNorm: {
      x: x / imgW,
      y: y / imgH,
      width: width / imgW,
      height: height / imgH,
    },
  };
}

/**
 * Projects a normalized point inside a cropped ROI back to full-frame normalized coordinates.
 */
export function projectCropPointToFullFrame(
  cropPointNorm: VisualGroundingNormPoint,
  actualCropNorm: VisualGroundingNormBox,
): VisualGroundingNormPoint {
  return {
    x: round4(clamp01(actualCropNorm.x + cropPointNorm.x * actualCropNorm.width)),
    y: round4(clamp01(actualCropNorm.y + cropPointNorm.y * actualCropNorm.height)),
  };
}

/**
 * Projects a normalized bounding box inside a cropped ROI back to full-frame normalized space.
 */
export function projectCropBoxToFullFrame(
  cropBoxNorm: VisualGroundingNormBox,
  actualCropNorm: VisualGroundingNormBox,
): VisualGroundingNormBox {
  const x = clamp01(actualCropNorm.x + cropBoxNorm.x * actualCropNorm.width);
  const y = clamp01(actualCropNorm.y + cropBoxNorm.y * actualCropNorm.height);
  const maxW = Math.max(0, 1 - x);
  const maxH = Math.max(0, 1 - y);
  return {
    x: round4(x),
    y: round4(y),
    width: round4(clamp(cropBoxNorm.width * actualCropNorm.width, 0, maxW)),
    height: round4(clamp(cropBoxNorm.height * actualCropNorm.height, 0, maxH)),
  };
}

/**
 * Maps a full-frame normalized point `[0, 1] x [0, 1]` to logical screen coordinates
 * (e.g., iOS logical points or desktop logical window bounds).
 */
export function normToLogicalPoint(
  pointNorm: VisualGroundingNormPoint,
  logicalScreenSize: VisualGroundingLogicalSize,
): VisualGroundingPoint {
  return {
    x: round2(clamp(pointNorm.x * logicalScreenSize.width, 0, logicalScreenSize.width)),
    y: round2(clamp(pointNorm.y * logicalScreenSize.height, 0, logicalScreenSize.height)),
  };
}

/**
 * Scrubs resolved API keys, Bearer headers, and raw base64 data URIs from error strings
 * so secrets and raw screenshot bytes NEVER leak into logs, events, or tool results.
 */
export function scrubVisualGroundingSecrets(
  raw: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let out = raw;
  for (const secret of extraSecrets) {
    const clean = secret?.trim();
    if (clean && clean.length >= 4) {
      out = out.split(clean).join("[REDACTED_SECRET]");
    }
  }
  out = out.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[REDACTED_IMAGE_DATA]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED_SECRET]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_SECRET]");
  return out;
}

const OCR_UI_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "button",
  "btn",
  "icon",
  "tab",
  "link",
  "field",
  "input",
  "textbox",
  "box",
  "label",
  "item",
  "menu",
  "option",
  "click",
  "tap",
  "press",
  "select",
  "on",
  "in",
  "at",
]);

function normalizeTextForOcr(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeOcr(normalized: string): string[] {
  return normalized ? normalized.split(" ").filter(Boolean) : [];
}

function isBoxInsideCropHint(
  box: VisualGroundingNormBox,
  cropHint: VisualGroundingCropHint | undefined,
): boolean {
  if (!cropHint) return true;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  return (
    cx >= cropHint.x - 1e-6 &&
    cx <= cropHint.x + cropHint.width + 1e-6 &&
    cy >= cropHint.y - 1e-6 &&
    cy <= cropHint.y + cropHint.height + 1e-6
  );
}

export interface LocalOcrMatch {
  box: LocalOcrBox;
  confidence: number;
  pointNorm: VisualGroundingNormPoint;
  boundingBoxNorm: VisualGroundingNormBox;
  matchedText: string;
}

/**
 * Matches a natural-language target description (e.g. `"Submit"` or `"Submit button"`)
 * against local OCR text boxes. Returns a match ONLY when confidence is high enough
 * (`>= Math.max(0.65, minConfidence)`) so ambiguous or icon-only targets fall through to VLM.
 */
export function matchLocalOcrQuery(
  boxes: readonly LocalOcrBox[],
  query: string,
  opts?: { minConfidence?: number; cropHint?: VisualGroundingCropHint },
): LocalOcrMatch | null {
  const normQuery = normalizeTextForOcr(query);
  if (!normQuery || boxes.length === 0) return null;

  const queryTokens = tokenizeOcr(normQuery);
  const significantTokens = queryTokens.filter((t) => !OCR_UI_STOP_WORDS.has(t));
  const strippedQuery = significantTokens.join(" ");
  const threshold = Math.max(0.65, opts?.minConfidence ?? 0.35);

  let best: { box: LocalOcrBox; score: number } | null = null;

  for (const box of boxes) {
    if (!isBoxInsideCropHint(box.boundingBoxNorm, opts?.cropHint)) {
      continue;
    }
    const boxConf = clamp01(box.confidence);
    if (boxConf <= 0) continue;

    const normText = normalizeTextForOcr(box.text);
    if (!normText) continue;

    let textScore = 0;
    if (normText === normQuery) {
      textScore = 1.0;
    } else if (strippedQuery && normText === strippedQuery) {
      textScore = 0.96;
    } else if (strippedQuery && strippedQuery.length >= 2) {
      const textTokens = tokenizeOcr(normText);
      const textTokenSet = new Set(textTokens);
      if (significantTokens.length > 0 && significantTokens.every((t) => textTokenSet.has(t))) {
        const precision = significantTokens.length / Math.max(1, textTokens.length);
        textScore = 0.8 + 0.14 * precision;
      } else if (textTokens.length > 0 && textTokens.every((t) => significantTokens.includes(t))) {
        const recall = textTokens.length / Math.max(1, significantTokens.length);
        if (recall >= 0.5 && normText.length >= 2) {
          textScore = 0.72 + 0.18 * recall;
        }
      } else if (normText.includes(strippedQuery) && strippedQuery.length >= 3) {
        const ratio = strippedQuery.length / Math.max(strippedQuery.length, normText.length);
        if (ratio >= 0.5) {
          textScore = 0.75 + 0.15 * ratio;
        }
      }
    }

    const combined = round4(clamp01(textScore * boxConf));
    if (combined >= threshold && (!best || combined > best.score)) {
      best = { box, score: combined };
    }
  }

  if (!best) return null;

  const b = best.box.boundingBoxNorm;
  return {
    box: best.box,
    confidence: best.score,
    pointNorm: {
      x: round4(clamp01(b.x + b.width / 2)),
      y: round4(clamp01(b.y + b.height / 2)),
    },
    boundingBoxNorm: {
      x: round4(clamp01(b.x)),
      y: round4(clamp01(b.y)),
      width: round4(clamp(b.width, 0, 1 - clamp01(b.x))),
      height: round4(clamp(b.height, 0, 1 - clamp01(b.y))),
    },
    matchedText: best.box.text.slice(0, 500),
  };
}

/**
 * Builds a sanitized environment for visual grounding subprocesses: strips all secrets via
 * `sanitizeSubprocessEnv` and, on macOS (`darwin`), drops stale/empty/nonexistent `SDKROOT`
 * values that would otherwise cause `xcrun` / `swiftc` / `swift` to exit 72 immediately.
 */
export function buildSanitizedVisualSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: {
    platform?: NodeJS.Platform;
    exists?: (targetPath: string) => boolean;
  } = {},
): NodeJS.ProcessEnv {
  const env = sanitizeSubprocessEnv(baseEnv);
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin" && typeof env.SDKROOT === "string") {
    const sdkRoot = env.SDKROOT.trim();
    const checkExists = opts.exists ?? existsSync;
    if (!sdkRoot || !checkExists(sdkRoot)) {
      delete env.SDKROOT;
    }
  }
  return env;
}

async function runSafeVisualSubprocess(
  bin: string,
  args: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<SubprocessResult> {
  if (opts.signal?.aborted) {
    return { code: null, stdout: "", stderr: "Aborted", timedOut: true };
  }
  return await new Promise<SubprocessResult>((resolvePromise) => {
    const child = spawn(bin, [...args], {
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedVisualSubprocessEnv(process.env),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killing = false;

    const terminateChild = () => {
      if (killing) return;
      killing = true;
      if (child.pid) {
        void killProcessTree(child.pid, 500);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, Math.max(100, opts.timeoutMs));

    const onAbort = () => {
      timedOut = true;
      terminateChild();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_SUBPROCESS_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, stdout, stderr, timedOut });
    };

    child.on("error", (err) => {
      stderr = err.message;
      finish(null);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

const MACOS_VISION_OCR_SWIFT_SOURCE = `
import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count >= 2 else {
  fputs("missing image path\\n", stderr)
  exit(2)
}

let imageURL = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
  fputs("failed to load image\\n", stderr)
  exit(3)
}

func makeVisionRequest(cpuOnly: Bool) -> VNRecognizeTextRequest {
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.usesLanguageCorrection = true
  let preferredLanguages = ["zh-Hans", "zh-Hant", "en-US"]
  if #available(macOS 12.0, *),
     let supported = try? req.supportedRecognitionLanguages(),
     !supported.isEmpty {
    let supportedSet = Set(supported)
    let filtered = preferredLanguages.filter { supportedSet.contains($0) }
    if !filtered.isEmpty {
      req.recognitionLanguages = filtered
    }
  } else {
    req.recognitionLanguages = preferredLanguages
  }
  if cpuOnly {
    req.usesCPUOnly = true
  }
  return req
}

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
var request = makeVisionRequest(cpuOnly: false)
do {
  try handler.perform([request])
} catch {
  // Virtualized macOS runners lacking Metal/ANE passthrough can fail Espresso init; retry on CPU.
  let cpuRequest = makeVisionRequest(cpuOnly: true)
  do {
    try handler.perform([cpuRequest])
    request = cpuRequest
  } catch {
    fputs("vision error\\n", stderr)
    exit(4)
  }
}

var out: [[String: Any]] = []
for obs in request.results ?? [] {
  guard let cand = obs.topCandidates(1).first else { continue }
  let box = obs.boundingBox
  // Vision uses bottom-left origin; flip Y to top-left origin in [0, 1]
  let boxX = Double(box.origin.x)
  let boxY = Double(box.origin.y)
  let boxW = Double(box.size.width)
  let boxH = Double(box.size.height)
  let rawTopY = 1.0 - boxY - boxH
  let topY = max(0.0, min(1.0, rawTopY))
  let leftX = max(0.0, min(1.0, boxX))
  let maxW = 1.0 - leftX
  let maxH = 1.0 - topY
  let w = max(0.0, min(maxW, boxW))
  let h = max(0.0, min(maxH, boxH))
  out.append([
    "text": cand.string,
    "confidence": Double(cand.confidence),
    "x": leftX,
    "y": topY,
    "width": w,
    "height": h,
  ])
}

let data = try JSONSerialization.data(withJSONObject: out, options: [])
if let json = String(data: data, encoding: .utf8) {
  print(json)
}
`.trim();

const MACOS_VISION_OCR_HASH = createHash("sha256")
  .update(MACOS_VISION_OCR_SWIFT_SOURCE)
  .digest("hex")
  .slice(0, 12);

const macOsVisionCompileInFlight = new Map<string, Promise<string | null>>();

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getCachedMacOsVisionOcrBinaryPath(cacheDir = tmpdir()): string {
  return join(cacheDir, `nous-vg-ocr-${MACOS_VISION_OCR_HASH}`);
}

async function resolveMacOsSdkPath(opts: {
  xcrunBin: string;
  timeoutMs: number;
  signal?: AbortSignal;
  runSubprocess: VisualSubprocessRunner;
}): Promise<string | null> {
  try {
    const res = await opts.runSubprocess(opts.xcrunBin, ["--sdk", "macosx", "--show-sdk-path"], {
      timeoutMs: Math.min(Math.max(opts.timeoutMs, 3_000), 8_000),
      signal: opts.signal,
    });
    if (res.code !== 0 || res.timedOut) {
      return null;
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1]! : null;
  } catch {
    return null;
  }
}

async function ensureCompiledMacOsVisionOcrBinary(opts: {
  xcrunBin: string | null;
  swiftcBin: string | null;
  scriptPath: string;
  cacheDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  runSubprocess: VisualSubprocessRunner;
  resolveSdkPath: () => Promise<string | null>;
}): Promise<string | null> {
  const targetBin = getCachedMacOsVisionOcrBinaryPath(opts.cacheDir);
  if (isExecutableFile(targetBin)) {
    return targetBin;
  }
  const existingPromise = macOsVisionCompileInFlight.get(targetBin);
  if (existingPromise) {
    return existingPromise;
  }
  const compilePromise = (async (): Promise<string | null> => {
    const tmpBin = join(
      opts.cacheDir,
      `.nous-vg-ocr-${MACOS_VISION_OCR_HASH}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      const compileTimeoutMs = Math.min(Math.max(opts.timeoutMs, 10_000), 30_000);
      const sdkPath = opts.xcrunBin ? await opts.resolveSdkPath() : null;
      let compileRes: SubprocessResult | null = null;

      if (opts.xcrunBin) {
        const xcrunArgs = sdkPath
          ? ["--sdk", "macosx", "swiftc", "-O", "-sdk", sdkPath, opts.scriptPath, "-o", tmpBin]
          : ["--sdk", "macosx", "swiftc", "-O", opts.scriptPath, "-o", tmpBin];
        compileRes = await opts.runSubprocess(opts.xcrunBin, xcrunArgs, {
          timeoutMs: compileTimeoutMs,
          signal: opts.signal,
        });
      }

      if (
        (!compileRes || compileRes.code !== 0 || !existsSync(tmpBin)) &&
        !compileRes?.timedOut &&
        !opts.signal?.aborted &&
        opts.swiftcBin
      ) {
        rmSync(tmpBin, { force: true });
        const swiftcArgs = sdkPath
          ? ["-O", "-sdk", sdkPath, opts.scriptPath, "-o", tmpBin]
          : ["-O", opts.scriptPath, "-o", tmpBin];
        compileRes = await opts.runSubprocess(opts.swiftcBin, swiftcArgs, {
          timeoutMs: compileTimeoutMs,
          signal: opts.signal,
        });
      }

      if (!compileRes || compileRes.code !== 0 || compileRes.timedOut || !existsSync(tmpBin)) {
        return null;
      }
      if (process.platform !== "win32") {
        try {
          chmodSync(tmpBin, 0o755);
        } catch {
          // Best-effort chmod
        }
      }
      try {
        renameSync(tmpBin, targetBin);
      } catch {
        // Another process may have raced and installed targetBin first
        if (!isExecutableFile(targetBin)) {
          return null;
        }
      }
      return isExecutableFile(targetBin) ? targetBin : null;
    } catch {
      return null;
    } finally {
      rmSync(tmpBin, { force: true });
    }
  })().finally(() => {
    macOsVisionCompileInFlight.delete(targetBin);
  });

  macOsVisionCompileInFlight.set(targetBin, compilePromise);
  return compilePromise;
}

/**
 * macOS zero-cost local Apple Vision OCR runner (returns `null` on non-macOS or if `xcrun`/`swiftc`/`swift`
 * is unavailable). Resolves the matching macOS SDK via `xcrun --sdk macosx --show-sdk-path` (avoiding
 * Xcode/CLT SDK mismatch), compiles the static Vision helper once via `xcrun --sdk macosx swiftc -O`
 * (falling back to `swiftc -O`) into a deterministic hash-keyed cached binary under `os.tmpdir()`
 * (atomic rename) for sub-second repeat runs, and falls back to `swift <script>` if compilation fails.
 * Never leaks environment secrets and always removes temporary image/script files.
 */
export async function runMacOsVisionOcr(input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  imageSizePx: VisualGroundingSizePx;
  timeoutMs: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  findOnPath?: (bin: string) => string | null;
  runSubprocess?: VisualSubprocessRunner;
  cacheDir?: string;
}): Promise<LocalOcrBox[] | null> {
  const platform = input.platform ?? process.platform;
  if (platform !== "darwin") {
    return null;
  }
  const findBin = input.findOnPath ?? findExecutableOnPath;
  const runProc = input.runSubprocess ?? runSafeVisualSubprocess;
  const cacheDir = input.cacheDir ?? tmpdir();
  const cachedBinPath = getCachedMacOsVisionOcrBinaryPath(cacheDir);
  const hasPrebuiltBin = isExecutableFile(cachedBinPath);
  const xcrunBin = hasPrebuiltBin ? null : findBin("xcrun");
  const swiftcBin = hasPrebuiltBin ? null : findBin("swiftc");
  const swiftBin = findBin("swift");
  if (!hasPrebuiltBin && !xcrunBin && !swiftcBin && !swiftBin) {
    return null;
  }

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-vg-ocr-")));
  const ext =
    input.mimeType === "image/jpeg" ? "jpg" : input.mimeType === "image/webp" ? "webp" : "png";
  const imagePath = join(workDir, `frame.${ext}`);
  const scriptPath = join(workDir, "vision-ocr.swift");
  try {
    writeFileSync(imagePath, input.data, { mode: 0o600 });

    let compiledBin: string | null = hasPrebuiltBin ? cachedBinPath : null;
    let resolvedSdkPath: string | null | undefined;
    const getResolvedSdkPath = async (): Promise<string | null> => {
      if (resolvedSdkPath !== undefined) return resolvedSdkPath;
      if (!xcrunBin) {
        resolvedSdkPath = null;
        return null;
      }
      resolvedSdkPath = await resolveMacOsSdkPath({
        xcrunBin,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        runSubprocess: runProc,
      });
      return resolvedSdkPath;
    };

    if (!compiledBin && (xcrunBin || swiftcBin)) {
      writeFileSync(scriptPath, MACOS_VISION_OCR_SWIFT_SOURCE, { mode: 0o600 });
      compiledBin = await ensureCompiledMacOsVisionOcrBinary({
        xcrunBin,
        swiftcBin,
        scriptPath,
        cacheDir,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        runSubprocess: runProc,
        resolveSdkPath: getResolvedSdkPath,
      });
    }

    let res: SubprocessResult | null = null;
    // Respect caller timeout up to 30s (first launch of a freshly compiled macOS binary can
    // spend ~10-15s in macOS first-launch verification + Vision model warm-up).
    const runTimeoutMs = Math.min(Math.max(input.timeoutMs, 100), 30_000);
    if (compiledBin) {
      res = await runProc(compiledBin, [imagePath], {
        timeoutMs: runTimeoutMs,
        signal: input.signal,
      });
    } else if (xcrunBin || swiftBin) {
      if (!existsSync(scriptPath)) {
        writeFileSync(scriptPath, MACOS_VISION_OCR_SWIFT_SOURCE, { mode: 0o600 });
      }
      const sdkPath = xcrunBin ? await getResolvedSdkPath() : null;
      if (xcrunBin) {
        const xcrunSwiftArgs = sdkPath
          ? ["--sdk", "macosx", "swift", "-sdk", sdkPath, scriptPath, imagePath]
          : ["--sdk", "macosx", "swift", scriptPath, imagePath];
        res = await runProc(xcrunBin, xcrunSwiftArgs, {
          timeoutMs: runTimeoutMs,
          signal: input.signal,
        });
      }
      if ((!res || res.code !== 0) && !res?.timedOut && !input.signal?.aborted && swiftBin) {
        const swiftArgs = sdkPath
          ? ["-sdk", sdkPath, scriptPath, imagePath]
          : [scriptPath, imagePath];
        res = await runProc(swiftBin, swiftArgs, {
          timeoutMs: runTimeoutMs,
          signal: input.signal,
        });
      }
    }

    if (!res || res.code !== 0 || res.timedOut) {
      return null;
    }
    const parsed = JSON.parse(res.stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return null;
    const boxes: LocalOcrBox[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      const x = Number(obj.x);
      const y = Number(obj.y);
      const width = Number(obj.width);
      const height = Number(obj.height);
      const confidence = Number(obj.confidence);
      if (
        !text ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        !Number.isFinite(confidence)
      ) {
        continue;
      }
      const cx = clamp01(x);
      const cy = clamp01(y);
      boxes.push({
        text,
        confidence: clamp01(confidence),
        boundingBoxNorm: {
          x: cx,
          y: cy,
          width: clamp(width, 0, 1 - cx),
          height: clamp(height, 0, 1 - cy),
        },
      });
    }
    return boxes;
  } catch {
    return null;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const CJK_TRAILING_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const CJK_LEADING_CHAR_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function joinTesseractLineTokens(tokens: readonly string[]): string {
  let out = "";
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    if (!out) {
      out = token;
      continue;
    }
    if (CJK_TRAILING_CHAR_RE.test(out) && CJK_LEADING_CHAR_RE.test(token)) {
      out += token;
    } else {
      out += ` ${token}`;
    }
  }
  return out;
}

/**
 * Parses Tesseract TSV output (`level`, `page_num`, `block_num`, `par_num`, `line_num`,
 * `word_num`, `left`, `top`, `width`, `height`, `conf`, `text`) into normalized `[0, 1]`
 * `LocalOcrBox` entries. Groups contiguous words on the same `(page, block, par, line)` into
 * line-level boxes (smartly joining CJK characters without spaces and Latin words with spaces)
 * while retaining individual word-level boxes so both multi-word/CJK phrases and single tokens
 * match reliably via `matchLocalOcrQuery`.
 */
export function parseTesseractTsvOutput(
  tsv: string,
  imageSizePx: VisualGroundingSizePx,
): LocalOcrBox[] {
  const imgW = Math.max(1, Math.trunc(imageSizePx.width));
  const imgH = Math.max(1, Math.trunc(imageSizePx.height));
  if (!tsv || !tsv.trim()) return [];

  const rawLines = tsv.split(/\r?\n/);
  let colIdx = {
    level: 0,
    page: 1,
    block: 2,
    par: 3,
    line: 4,
    left: 6,
    top: 7,
    width: 8,
    height: 9,
    conf: 10,
    text: 11,
  };
  let startRow = 0;

  // Locate optional header row
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!.trim();
    if (!line) continue;
    const cols = rawLines[i]!.split("\t").map((c) => c.trim().toLowerCase());
    if (cols.includes("level") && cols.includes("left") && cols.includes("text")) {
      colIdx = {
        level: cols.indexOf("level"),
        page: cols.indexOf("page_num"),
        block: cols.indexOf("block_num"),
        par: cols.indexOf("par_num"),
        line: cols.indexOf("line_num"),
        left: cols.indexOf("left"),
        top: cols.indexOf("top"),
        width: cols.indexOf("width"),
        height: cols.indexOf("height"),
        conf: cols.indexOf("conf"),
        text: cols.indexOf("text"),
      };
      startRow = i + 1;
    }
    break;
  }

  interface ParsedWord {
    lineKey: string;
    left: number;
    top: number;
    right: number;
    bottom: number;
    confidence: number;
    text: string;
  }

  const lineGroups = new Map<string, ParsedWord[]>();

  for (let i = startRow; i < rawLines.length; i++) {
    const row = rawLines[i]!;
    if (!row) continue;
    const cols = row.split("\t");
    if (cols.length <= Math.max(colIdx.left, colIdx.top, colIdx.width, colIdx.height, colIdx.conf, colIdx.text)) {
      continue;
    }
    const level = Number.parseInt(cols[colIdx.level] ?? "", 10);
    if (level !== 5) continue;

    // Preserve any tabs inside text column if present
    const text = cols.slice(colIdx.text).join("\t").trim();
    if (!text) continue;

    const left = Number(cols[colIdx.left]);
    const top = Number(cols[colIdx.top]);
    const width = Number(cols[colIdx.width]);
    const height = Number(cols[colIdx.height]);
    const rawConf = Number(cols[colIdx.conf]);

    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      !Number.isFinite(rawConf) ||
      rawConf < 0
    ) {
      continue;
    }

    const confidence = round4(clamp01(rawConf > 1 ? rawConf / 100 : rawConf));
    const page = colIdx.page >= 0 ? (cols[colIdx.page] ?? "0") : "0";
    const block = colIdx.block >= 0 ? (cols[colIdx.block] ?? "0") : "0";
    const par = colIdx.par >= 0 ? (cols[colIdx.par] ?? "0") : "0";
    const line = colIdx.line >= 0 ? (cols[colIdx.line] ?? "0") : "0";
    const lineKey = `${page}:${block}:${par}:${line}`;

    const word: ParsedWord = {
      lineKey,
      left,
      top,
      right: left + width,
      bottom: top + height,
      confidence,
      text,
    };
    const bucket = lineGroups.get(lineKey);
    if (bucket) {
      bucket.push(word);
    } else {
      lineGroups.set(lineKey, [word]);
    }
  }

  const toNormBox = (
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): VisualGroundingNormBox => {
    const x = round4(clamp01(left / imgW));
    const y = round4(clamp01(top / imgH));
    const w = round4(clamp((right - left) / imgW, 0, 1 - x));
    const h = round4(clamp((bottom - top) / imgH, 0, 1 - y));
    return { x, y, width: w, height: h };
  };

  const boxes: LocalOcrBox[] = [];
  for (const words of lineGroups.values()) {
    if (words.length === 0) continue;
    // Emit grouped line-level box when line has >= 2 words
    if (words.length >= 2) {
      let minLeft = Infinity;
      let minTop = Infinity;
      let maxRight = -Infinity;
      let maxBottom = -Infinity;
      let confSum = 0;
      const tokens: string[] = [];
      for (const w of words) {
        if (w.left < minLeft) minLeft = w.left;
        if (w.top < minTop) minTop = w.top;
        if (w.right > maxRight) maxRight = w.right;
        if (w.bottom > maxBottom) maxBottom = w.bottom;
        confSum += w.confidence;
        tokens.push(w.text);
      }
      const lineText = joinTesseractLineTokens(tokens);
      if (lineText) {
        boxes.push({
          text: lineText,
          confidence: round4(clamp01(confSum / words.length)),
          boundingBoxNorm: toNormBox(minLeft, minTop, maxRight, maxBottom),
        });
      }
    }
    // Always keep individual word-level boxes as well
    for (const w of words) {
      boxes.push({
        text: w.text,
        confidence: w.confidence,
        boundingBoxNorm: toNormBox(w.left, w.top, w.right, w.bottom),
      });
    }
  }

  return boxes;
}

const TESSERACT_LANG_CODE_RE = /^[a-zA-Z0-9_-]{2,32}$/;

let cachedTesseractLangProbe: { bin: string | null; langs: string[] } | null = null;

export function resetTesseractLangCacheForTests(): void {
  cachedTesseractLangProbe = null;
}

export function parseTesseractListLangsOutput(stdout: string, stderr = ""): string[] {
  const combined = `${stdout}\n${stderr}`;
  const seen = new Set<string>();
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase().startsWith("list of available languages")) continue;
    if (TESSERACT_LANG_CODE_RE.test(line)) {
      seen.add(line);
    }
  }
  return [...seen].sort();
}

export function selectTesseractLangArg(installedLangs: readonly string[]): string | null {
  const langSet = new Set(installedLangs);
  if (langSet.has("chi_sim") && langSet.has("eng")) {
    return "chi_sim+eng";
  }
  if (langSet.has("eng")) {
    return "eng";
  }
  return null;
}

async function probeTesseractLangs(opts?: {
  findOnPath?: (bin: string) => string | null;
  runSubprocess?: VisualSubprocessRunner;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<{ bin: string | null; langs: string[] }> {
  const isCustomInjected = Boolean(opts?.findOnPath || opts?.runSubprocess);
  if (!isCustomInjected && !opts?.forceRefresh && cachedTesseractLangProbe) {
    return cachedTesseractLangProbe;
  }

  const findBin = opts?.findOnPath ?? findExecutableOnPath;
  const runProc = opts?.runSubprocess ?? runSafeVisualSubprocess;
  const bin = findBin("tesseract");
  if (!bin) {
    const miss = { bin: null, langs: [] as string[] };
    if (!isCustomInjected) cachedTesseractLangProbe = miss;
    return miss;
  }

  let langs: string[] = [];
  try {
    const res = await runProc(bin, ["--list-langs"], {
      timeoutMs: 4_000,
      signal: opts?.signal,
    });
    if (res.code === 0 && !res.timedOut) {
      langs = parseTesseractListLangsOutput(res.stdout, res.stderr);
    }
  } catch {
    langs = [];
  }

  const result = { bin, langs };
  if (!isCustomInjected) {
    cachedTesseractLangProbe = result;
  }
  return result;
}

/**
 * Probes sanitized, read-only local zero-cost OCR readiness on the current Hub host
 * (`darwinVision` on macOS, plus cross-platform `tesseract` and installed language codes).
 * Never returns filesystem paths or secrets.
 */
export async function probeLocalOcrCapabilities(opts?: {
  platform?: NodeJS.Platform;
  findOnPath?: (bin: string) => string | null;
  runSubprocess?: VisualSubprocessRunner;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<VisualGroundingLocalOcrCapabilities> {
  const platform = opts?.platform ?? process.platform;
  const findBin = opts?.findOnPath ?? findExecutableOnPath;
  const darwinVision =
    platform === "darwin" && Boolean(findBin("swiftc") || findBin("swift"));
  const tess = await probeTesseractLangs({
    findOnPath: opts?.findOnPath,
    runSubprocess: opts?.runSubprocess,
    forceRefresh: opts?.forceRefresh,
    signal: opts?.signal,
  });
  return {
    darwinVision,
    tesseract: Boolean(tess.bin),
    tesseractLangs: [...tess.langs],
  };
}

/**
 * Cross-platform zero-cost local Tesseract OCR runner (`tesseract <image> stdout --psm 6 [-l ...] tsv`).
 * Uses strict secret-free subprocess environment, caches installed language discovery once per
 * process (`chi_sim+eng` > `eng` > default), and always cleans temporary files in `finally`.
 */
export async function runTesseractLocalOcr(input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  imageSizePx: VisualGroundingSizePx;
  timeoutMs: number;
  signal?: AbortSignal;
  findOnPath?: (bin: string) => string | null;
  runSubprocess?: VisualSubprocessRunner;
  langsOverride?: readonly string[];
}): Promise<LocalOcrBox[] | null> {
  const runProc = input.runSubprocess ?? runSafeVisualSubprocess;
  const tess = input.langsOverride
    ? {
        bin: (input.findOnPath ?? findExecutableOnPath)("tesseract"),
        langs: [...input.langsOverride],
      }
    : await probeTesseractLangs({
        findOnPath: input.findOnPath,
        runSubprocess: input.runSubprocess,
        signal: input.signal,
      });

  if (!tess.bin) {
    return null;
  }

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-vg-tess-")));
  const ext =
    input.mimeType === "image/jpeg" ? "jpg" : input.mimeType === "image/webp" ? "webp" : "png";
  const imagePath = join(workDir, `frame.${ext}`);
  try {
    writeFileSync(imagePath, input.data, { mode: 0o600 });
    const selectedLang = selectTesseractLangArg(tess.langs);
    const args: string[] = [imagePath, "stdout", "--psm", "6"];
    if (selectedLang) {
      args.push("-l", selectedLang);
    }
    args.push("tsv");

    const res = await runProc(tess.bin, args, {
      timeoutMs: Math.min(input.timeoutMs, 10_000),
      signal: input.signal,
    });
    if (res.code !== 0 || res.timedOut) {
      return null;
    }
    return parseTesseractTsvOutput(res.stdout, input.imageSizePx);
  } catch {
    return null;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runHostImageTranscodeOrCrop(input: {
  data: Buffer;
  mimeType: VisualGroundingImageMimeType;
  outFormat: "jpeg" | "png";
  quality?: number;
  maxWidth?: number;
  cropPx?: VisualGroundingPixelRect;
  timeoutMs: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  findOnPath?: (bin: string) => string | null;
}): Promise<{ data: Buffer; mimeType: "image/jpeg" | "image/png" } | null> {
  const platform = input.platform ?? process.platform;
  const findBin = input.findOnPath ?? findExecutableOnPath;
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-vg-img-")));
  const inExt =
    input.mimeType === "image/jpeg" ? "jpg" : input.mimeType === "image/webp" ? "webp" : "png";
  const outExt = input.outFormat === "jpeg" ? "jpg" : "png";
  const outMime: "image/jpeg" | "image/png" =
    input.outFormat === "jpeg" ? "image/jpeg" : "image/png";
  const inPath = join(workDir, `in.${inExt}`);
  const outPath = join(workDir, `out.${outExt}`);
  const quality = clamp(Math.round(input.quality ?? 78), 30, 95);

  try {
    writeFileSync(inPath, input.data, { mode: 0o600 });

    // 1. macOS native `sips`
    if (platform === "darwin") {
      const sipsBin = findBin("sips");
      if (sipsBin) {
        const args: string[] = [];
        if (input.cropPx) {
          args.push(
            "--cropOffset",
            String(input.cropPx.y),
            String(input.cropPx.x),
            "--cropToHeightWidth",
            String(input.cropPx.height),
            String(input.cropPx.width),
          );
        }
        if (input.maxWidth && input.maxWidth > 0) {
          args.push("--resampleWidth", String(Math.round(input.maxWidth)));
        }
        args.push("-s", "format", input.outFormat);
        if (input.outFormat === "jpeg") {
          args.push("-s", "formatOptions", String(quality));
        }
        args.push(inPath, "--out", outPath);
        const res = await runSafeVisualSubprocess(sipsBin, args, {
          timeoutMs: input.timeoutMs,
          signal: input.signal,
        });
        if (res.code === 0 && !res.timedOut && existsSync(outPath)) {
          return { data: readFileSync(outPath), mimeType: outMime };
        }
      }
    }

    // 2. ImageMagick (`magick` or `convert`)
    const magickBin = findBin("magick") ?? findBin("convert");
    if (magickBin) {
      const args: string[] = [inPath];
      if (input.cropPx) {
        args.push(
          "-crop",
          `${input.cropPx.width}x${input.cropPx.height}+${input.cropPx.x}+${input.cropPx.y}`,
          "+repage",
        );
      }
      if (input.maxWidth && input.maxWidth > 0) {
        args.push("-resize", `${Math.round(input.maxWidth)}x>`);
      }
      if (input.outFormat === "jpeg") {
        args.push("-quality", String(quality), `jpeg:${outPath}`);
      } else {
        args.push(`png:${outPath}`);
      }
      const res = await runSafeVisualSubprocess(magickBin, args, {
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (res.code === 0 && !res.timedOut && existsSync(outPath)) {
        return { data: readFileSync(outPath), mimeType: outMime };
      }
    }

    // 3. `ffmpeg`
    const ffmpegBin = findBin("ffmpeg");
    if (ffmpegBin) {
      const filters: string[] = [];
      if (input.cropPx) {
        filters.push(
          `crop=${input.cropPx.width}:${input.cropPx.height}:${input.cropPx.x}:${input.cropPx.y}`,
        );
      }
      if (input.maxWidth && input.maxWidth > 0) {
        filters.push(`scale='min(${Math.round(input.maxWidth)},iw)':-2`);
      }
      const args: string[] = ["-y", "-loglevel", "error", "-i", inPath];
      if (filters.length > 0) {
        args.push("-vf", filters.join(","));
      }
      if (input.outFormat === "jpeg") {
        const qscale = Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29)));
        args.push("-q:v", String(qscale));
      }
      args.push("-frames:v", "1", outPath);
      const res = await runSafeVisualSubprocess(ffmpegBin, args, {
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (res.code === 0 && !res.timedOut && existsSync(outPath)) {
        return { data: readFileSync(outPath), mimeType: outMime };
      }
    }

    // 4. `python3` Pillow
    const pythonBin = findBin("python3") ?? findBin("python");
    if (pythonBin) {
      const pyScript = [
        "import sys",
        "from PIL import Image",
        "im = Image.open(sys.argv[1])",
        "cx, cy, cw, ch = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])",
        "if cw > 0 and ch > 0:",
        "    im = im.crop((cx, cy, cx + cw, cy + ch))",
        "max_w = int(sys.argv[7])",
        "if max_w > 0 and im.width > max_w:",
        "    nh = max(1, round(im.height * (max_w / im.width)))",
        "    im = im.resize((max_w, nh))",
        "fmt = sys.argv[8]",
        "if fmt == 'jpeg':",
        "    im = im.convert('RGB')",
        "    im.save(sys.argv[2], format='JPEG', quality=int(sys.argv[9]), optimize=True)",
        "else:",
        "    im.save(sys.argv[2], format='PNG', optimize=True)",
      ].join("\n");
      const crop = input.cropPx ?? { x: 0, y: 0, width: 0, height: 0 };
      const res = await runSafeVisualSubprocess(
        pythonBin,
        [
          "-c",
          pyScript,
          inPath,
          outPath,
          String(crop.x),
          String(crop.y),
          String(crop.width),
          String(crop.height),
          String(input.maxWidth ? Math.round(input.maxWidth) : 0),
          input.outFormat,
          String(quality),
        ],
        { timeoutMs: input.timeoutMs, signal: input.signal },
      );
      if (res.code === 0 && !res.timedOut && existsSync(outPath)) {
        return { data: readFileSync(outPath), mimeType: outMime };
      }
    }

    return null;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Ensures screenshot bytes fit within `maxBytes` (default 512 KiB) before sending to VLM.
 */
export async function compactImageForVlm(
  data: Buffer,
  mimeType: VisualGroundingImageMimeType,
  opts?: {
    maxBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    imageCompactor?: VisualGroundingImageCompactor;
    platform?: NodeJS.Platform;
  },
): Promise<{ data: Buffer; mimeType: VisualGroundingImageMimeType }> {
  const maxBytes = opts?.maxBytes ?? VISUAL_GROUNDING_MAX_IMAGE_BYTES;
  if (data.byteLength <= maxBytes) {
    return { data, mimeType };
  }
  const timeoutMs = opts?.timeoutMs ?? 8_000;
  if (opts?.imageCompactor) {
    const compacted = await opts.imageCompactor({
      data,
      mimeType,
      maxBytes,
      timeoutMs,
      signal: opts.signal,
    });
    if (compacted && compacted.data.byteLength > 0 && compacted.data.byteLength <= maxBytes) {
      return compacted;
    }
  }

  let best: { data: Buffer; mimeType: VisualGroundingImageMimeType } = { data, mimeType };
  const steps: Array<{ quality: number; maxWidth?: number }> = [
    { quality: 78, maxWidth: 1440 },
    { quality: 65, maxWidth: 1080 },
    { quality: 52, maxWidth: 800 },
  ];
  for (const step of steps) {
    if (opts?.signal?.aborted) break;
    const res = await runHostImageTranscodeOrCrop({
      data,
      mimeType,
      outFormat: "jpeg",
      quality: step.quality,
      maxWidth: step.maxWidth,
      timeoutMs,
      signal: opts?.signal,
      platform: opts?.platform,
    });
    if (res && res.data.byteLength < best.data.byteLength) {
      best = res;
      if (best.data.byteLength <= maxBytes) {
        return best;
      }
    }
  }
  return best;
}

/**
 * Crops an exact pixel rectangle from `data` using an injectable cropper or host CLI tool.
 */
export async function cropImageRegion(
  data: Buffer,
  mimeType: VisualGroundingImageMimeType,
  rectPx: VisualGroundingPixelRect,
  opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    imageCropper?: VisualGroundingImageCropper;
    platform?: NodeJS.Platform;
  },
): Promise<{ data: Buffer; mimeType: VisualGroundingImageMimeType } | null> {
  const timeoutMs = opts?.timeoutMs ?? 8_000;
  if (opts?.imageCropper) {
    return await opts.imageCropper({
      data,
      mimeType,
      rectPx,
      timeoutMs,
      signal: opts.signal,
    });
  }
  const outFormat = mimeType === "image/jpeg" ? "jpeg" : "png";
  return await runHostImageTranscodeOrCrop({
    data,
    mimeType,
    outFormat,
    quality: 85,
    cropPx: rectPx,
    timeoutMs,
    signal: opts?.signal,
    platform: opts?.platform,
  });
}

export interface ParsedVlmGroundingOutput {
  found: boolean;
  pointNorm?: VisualGroundingNormPoint;
  boundingBoxNorm?: VisualGroundingNormBox;
  confidence: number;
  label?: string;
}

/**
 * Parses strict JSON coordinate output from an OpenAI-compatible grounding VLM.
 * Fails closed on non-JSON, missing fields, NaN, or out-of-range `[0, 1]` coordinates.
 */
export function parseVlmGroundingOutput(
  rawContent: string,
): { ok: true; data: ParsedVlmGroundingOutput } | { ok: false; reason: string } {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return { ok: false, reason: "VLM returned empty response" };
  }

  // Strip optional markdown code fence
  let candidate = trimmed;
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  }

  // Extract outermost JSON object if surrounded by brief prose
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return { ok: false, reason: "VLM response did not contain a JSON object" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return { ok: false, reason: "VLM response JSON could not be parsed" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "VLM response root must be a JSON object" };
  }

  const obj = parsed as Record<string, unknown>;
  const found = obj.found === undefined ? true : obj.found;
  if (typeof found !== "boolean") {
    return { ok: false, reason: "VLM response field 'found' must be a boolean" };
  }

  const rawConfidence = obj.confidence;
  const confidence =
    rawConfidence === undefined
      ? found
        ? 0.5
        : 0
      : typeof rawConfidence === "number"
        ? rawConfidence
        : Number.NaN;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { ok: false, reason: "VLM response field 'confidence' must be in [0, 1]" };
  }

  if (!found) {
    return { ok: true, data: { found: false, confidence } };
  }

  const xNorm = obj.x_norm;
  const yNorm = obj.y_norm;
  if (
    typeof xNorm !== "number" ||
    typeof yNorm !== "number" ||
    !Number.isFinite(xNorm) ||
    !Number.isFinite(yNorm) ||
    xNorm < 0 ||
    xNorm > 1 ||
    yNorm < 0 ||
    yNorm > 1
  ) {
    return {
      ok: false,
      reason: "VLM response must provide finite x_norm and y_norm within [0, 1]",
    };
  }

  let boundingBoxNorm: VisualGroundingNormBox | undefined;
  if (obj.bbox_norm && typeof obj.bbox_norm === "object" && !Array.isArray(obj.bbox_norm)) {
    const b = obj.bbox_norm as Record<string, unknown>;
    if (
      typeof b.x === "number" &&
      typeof b.y === "number" &&
      typeof b.width === "number" &&
      typeof b.height === "number" &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      Number.isFinite(b.width) &&
      Number.isFinite(b.height) &&
      b.x >= 0 &&
      b.x <= 1 &&
      b.y >= 0 &&
      b.y <= 1 &&
      b.width >= 0 &&
      b.height >= 0 &&
      b.x + b.width <= 1.0001 &&
      b.y + b.height <= 1.0001
    ) {
      boundingBoxNorm = {
        x: round4(b.x),
        y: round4(b.y),
        width: round4(Math.min(b.width, 1 - b.x)),
        height: round4(Math.min(b.height, 1 - b.y)),
      };
    }
  }

  const label =
    typeof obj.label === "string" && obj.label.trim().length > 0
      ? obj.label.trim().slice(0, 500)
      : undefined;

  return {
    ok: true,
    data: {
      found: true,
      pointNorm: { x: round4(xNorm), y: round4(yNorm) },
      ...(boundingBoxNorm ? { boundingBoxNorm } : {}),
      confidence: round4(confidence),
      ...(label ? { label } : {}),
    },
  };
}

function estimateVlmCallMicroUsd(
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined,
  config: VisualGroundingConfig,
): number {
  const promptTokens =
    typeof usage?.prompt_tokens === "number" &&
    Number.isFinite(usage.prompt_tokens) &&
    usage.prompt_tokens > 0
      ? usage.prompt_tokens
      : 0;
  const completionTokens =
    typeof usage?.completion_tokens === "number" &&
    Number.isFinite(usage.completion_tokens) &&
    usage.completion_tokens > 0
      ? usage.completion_tokens
      : 0;

  if (promptTokens > 0 || completionTokens > 0) {
    const raw =
      (promptTokens * config.inputMicroUsdPer1kTokens +
        completionTokens * config.outputMicroUsdPer1kTokens) /
      1_000;
    if (raw <= 0) return 0;
    return Math.max(1, Math.ceil(raw));
  }
  return config.fallbackStageMicroUsd;
}

function minExpectedStageMicroUsd(config: VisualGroundingConfig): number {
  const estimatedMinTokensCost = Math.ceil(
    (256 * config.inputMicroUsdPer1kTokens + 32 * config.outputMicroUsdPer1kTokens) / 1_000,
  );
  if (config.fallbackStageMicroUsd === 0 && estimatedMinTokensCost === 0) {
    return 0;
  }
  return Math.max(1, Math.min(config.fallbackStageMicroUsd || estimatedMinTokensCost, estimatedMinTokensCost || config.fallbackStageMicroUsd));
}

function buildVlmPrompt(query: string, stage: 1 | 2): string {
  const scopeNote =
    stage === 2
      ? "This image is a zoomed-in crop around a candidate region. Locate the exact click center of the target within THIS cropped image."
      : "Locate the exact click center of the target UI element in this screenshot.";
  return [
    scopeNote,
    `Target: ${JSON.stringify(query)}`,
    "Return ONLY a strict JSON object with normalized coordinates in [0, 1] (origin top-left):",
    '{"found":true,"x_norm":0.50,"y_norm":0.50,"bbox_norm":{"x":0.45,"y":0.47,"width":0.10,"height":0.06},"confidence":0.92,"label":"short label"}',
    'If the target is not visible, return ONLY: {"found":false,"confidence":0.0}',
  ].join("\n");
}

function extractChatCompletionText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const message = (choices[0] as { message?: { content?: unknown } })?.message;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

async function queryOpenAiCompatVlm(params: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  imageBytes: Buffer;
  mimeType: VisualGroundingImageMimeType;
  query: string;
  stage: 1 | 2;
  config: VisualGroundingConfig;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<
  | { ok: true; parsed: ParsedVlmGroundingOutput; microUsd: number }
  | { ok: false; errorCode: VisualGroundingErrorCode; error: string; microUsd: number }
> {
  const endpoint = `${params.baseUrl}/chat/completions`;
  const dataUri = `data:${params.mimeType};base64,${params.imageBytes.toString("base64")}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(params.apiKey ? { authorization: `Bearer ${params.apiKey}` } : {}),
  };

  let res: Response;
  try {
    res = await params.fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: params.signal,
      body: JSON.stringify({
        model: params.model,
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: "system",
            content:
              "You are a precision UI visual grounding assistant. Respond strictly with valid JSON and normalized [0, 1] top-left coordinates.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: buildVlmPrompt(params.query, params.stage) },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          },
        ],
      }),
    });
  } catch (err) {
    if (params.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return {
        ok: false,
        errorCode: "VISUAL_GROUNDING_TIMEOUT",
        error: `Visual grounding VLM request timed out after ${params.config.timeoutMs}ms`,
        microUsd: 0,
      };
    }
    const safeMsg = scrubVisualGroundingSecrets(
      err instanceof Error ? err.message : String(err),
      [params.apiKey],
    );
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_UPSTREAM_ERROR",
      error: `Visual grounding VLM request failed: ${safeMsg}`,
      microUsd: 0,
    };
  }

  let bodyText = "";
  try {
    bodyText = await res.text();
  } catch (err) {
    if (params.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return {
        ok: false,
        errorCode: "VISUAL_GROUNDING_TIMEOUT",
        error: `Visual grounding VLM response timed out after ${params.config.timeoutMs}ms`,
        microUsd: 0,
      };
    }
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_UPSTREAM_ERROR",
      error: "Failed to read VLM HTTP response body",
      microUsd: 0,
    };
  }

  if (!res.ok) {
    const safeSnippet = scrubVisualGroundingSecrets(bodyText.slice(0, 300), [params.apiKey]);
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_UPSTREAM_ERROR",
      error: `Visual grounding VLM returned HTTP ${res.status}: ${safeSnippet || res.statusText}`,
      microUsd: 0,
    };
  }

  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_MALFORMED_RESPONSE",
      error: "Visual grounding VLM returned non-JSON HTTP response",
      microUsd: 0,
    };
  }

  const usage = (json as { usage?: { prompt_tokens?: number; completion_tokens?: number } })?.usage;
  const microUsd = estimateVlmCallMicroUsd(usage, params.config);
  const text = extractChatCompletionText(json);
  const parsed = parseVlmGroundingOutput(text);
  if (!parsed.ok) {
    return {
      ok: false,
      errorCode: "VISUAL_GROUNDING_MALFORMED_RESPONSE",
      error: parsed.reason,
      microUsd,
    };
  }

  return { ok: true, parsed: parsed.data, microUsd };
}

/**
 * Executes the optional "System 1" Visual Grounding fallback pipeline:
 * - Gate: fail-closed when disabled or when A11y tree already has sufficient nodes (`>= 4`) unless `force: true`
 * - Stage 0: zero-cost local OCR (macOS Apple Vision OCR or injectable runner)
 * - Stage 1: OpenAI-compatible 7B grounding VLM on compacted (`<= 512 KiB`) image
 * - Stage 2: bounded ~35% ROI crop-zoom refinement around Stage 1 coordinate projected back to full frame
 */
export async function groundVisualTarget(
  input: GroundVisualTargetInput,
  configInput: VisualGroundingConfigInput,
  deps: VisualGroundingEngineDeps = {},
): Promise<VisualGroundingResponse> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const elapsedMs = () => Math.max(0, Math.round(now() - startedAt));

  const makeError = (
    errorCode: VisualGroundingErrorCode,
    error: string,
    estimatedMicroUsd = 0,
  ): VisualGroundingErrorResult => ({
    ok: false,
    errorCode,
    error,
    durationMs: elapsedMs(),
    estimatedMicroUsd,
    untrustedVisualHint: true,
  });

  const cfgParsed = VisualGroundingConfigSchema.safeParse(configInput);
  if (!cfgParsed.success) {
    const issue = cfgParsed.error.issues[0];
    const isUrlIssue = issue?.path?.[0] === "baseUrl";
    return makeError(
      isUrlIssue ? "VISUAL_GROUNDING_UNSAFE_URL" : "VISUAL_GROUNDING_DISABLED",
      `Invalid visual grounding configuration: ${issue?.message ?? cfgParsed.error.message}`,
    );
  }
  const config = cfgParsed.data;

  if (!config.enabled) {
    return makeError(
      "VISUAL_GROUNDING_DISABLED",
      "VISUAL_GROUNDING_DISABLED: Optional System 1 visual grounding is disabled by configuration.",
    );
  }

  // Strictly opt-in gating: skip visual grounding when A11y already exposes >= 4 interactive nodes unless force=true
  if (
    typeof input.request.a11yNodeCount === "number" &&
    input.request.a11yNodeCount > config.autoTriggerMaxA11yNodes &&
    !input.request.force
  ) {
    return makeError(
      "VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT",
      `VISUAL_GROUNDING_GATED_A11Y_SUFFICIENT: Accessibility tree has ${input.request.a11yNodeCount} interactive nodes (> ${config.autoTriggerMaxA11yNodes}); use A11y refs or pass force=true.`,
    );
  }

  const inspected = inspectVisualGroundingImage(input.imageBytes, input.mimeType);
  if (!inspected) {
    return makeError(
      "VISUAL_GROUNDING_INVALID_IMAGE",
      "VISUAL_GROUNDING_INVALID_IMAGE: Artifact payload is not a valid PNG, JPEG, or WebP image.",
    );
  }

  const imageSizePx = input.request.imageSizePx ?? inspected.sizePx;
  const logicalScreenSize = input.request.logicalScreenSize ?? imageSizePx;

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), config.timeoutMs);

  let totalMicroUsd = 0;

  try {
    const remainingMs = () => Math.max(0, config.timeoutMs - elapsedMs());

    // Stage 0: Zero-cost Local OCR fast-path
    const useLocalOcr = input.request.preferLocalOcr ?? config.preferLocalOcr;
    if (useLocalOcr) {
      const effectivePlatform = deps.platform ?? process.platform;
      const macOsRunner: LocalOcrRunner =
        deps.macOsVisionOcrRunner ??
        ((ocrInput) => runMacOsVisionOcr({ ...ocrInput, platform: effectivePlatform }));
      const tesseractRunner: LocalOcrRunner =
        deps.tesseractOcrRunner ?? ((ocrInput) => runTesseractLocalOcr(ocrInput));

      const ocrRunner: LocalOcrRunner =
        deps.localOcrRunner ??
        (async (ocrInput) => {
          if (effectivePlatform === "darwin") {
            const macBoxes = await macOsRunner(ocrInput).catch(() => null);
            if (macBoxes && macBoxes.length > 0) {
              return macBoxes;
            }
            if (ocrInput.signal?.aborted) return null;
            return await tesseractRunner({
              ...ocrInput,
              timeoutMs: remainingMs(),
            }).catch(() => null);
          }
          // On Linux / Windows, run cross-platform Tesseract local OCR directly
          return await tesseractRunner(ocrInput).catch(() => null);
        });
      const ocrBoxes = await ocrRunner({
        data: input.imageBytes,
        mimeType: inspected.mimeType,
        imageSizePx,
        timeoutMs: remainingMs(),
        signal: controller.signal,
      }).catch(() => null);

      if (controller.signal.aborted) {
        return makeError(
          "VISUAL_GROUNDING_TIMEOUT",
          `Visual grounding timed out during local OCR after ${config.timeoutMs}ms`,
        );
      }

      if (ocrBoxes && ocrBoxes.length > 0) {
        const match = matchLocalOcrQuery(ocrBoxes, input.request.query, {
          minConfidence: config.minConfidence,
          cropHint: input.request.cropHint,
        });
        if (match) {
          const result: VisualGroundingResult = {
            ok: true,
            backend: "local_ocr",
            pointNorm: match.pointNorm,
            pointLogical: normToLogicalPoint(match.pointNorm, logicalScreenSize),
            boundingBoxNorm: match.boundingBoxNorm,
            confidence: match.confidence,
            matchedText: match.matchedText,
            durationMs: elapsedMs(),
            estimatedMicroUsd: 0,
            untrustedVisualHint: true,
            imageSizePx,
            logicalScreenSize,
            artifactId: input.request.artifactId,
          };
          return result;
        }
      }
    }

    // Stage 1 + 2: OpenAI-compatible VLM fallback
    if (!config.baseUrl) {
      return makeError(
        "VISUAL_GROUNDING_NOT_FOUND",
        "VISUAL_GROUNDING_NOT_FOUND: Local OCR did not match target and no VLM baseUrl is configured.",
      );
    }

    const urlCheck = validateVisualGroundingBaseUrl(config.baseUrl, {
      allowLoopback: config.allowLoopback,
    });
    if (!urlCheck.ok) {
      return makeError(
        "VISUAL_GROUNDING_UNSAFE_URL",
        `VISUAL_GROUNDING_UNSAFE_URL: ${urlCheck.reason}`,
      );
    }

    const minStageCost = minExpectedStageMicroUsd(config);
    if (minStageCost > config.maxMicroUsdPerCall) {
      return makeError(
        "VISUAL_GROUNDING_BUDGET_EXCEEDED",
        `VISUAL_GROUNDING_BUDGET_EXCEEDED: maxMicroUsdPerCall (${config.maxMicroUsdPerCall}) is below minimum estimated VLM stage cost (${minStageCost}).`,
      );
    }

    const resolvedApiKey = config.apiKeyEnvVar
      ? (deps.credentials?.[config.apiKeyEnvVar] ?? process.env[config.apiKeyEnvVar])?.trim() ||
        undefined
      : undefined;
    const model = config.model ?? "default";
    const fetchImpl = deps.fetchImpl ?? fetch;

    // Optional initial cropHint narrows Stage 1 search region
    let stage1SourceBytes = input.imageBytes;
    let stage1SourceMime: VisualGroundingImageMimeType = inspected.mimeType;
    let stage1FrameNorm: VisualGroundingNormBox = { x: 0, y: 0, width: 1, height: 1 };

    if (input.request.cropHint) {
      const { rectPx, actualCropNorm } = cropNormToPixelRect(
        input.request.cropHint,
        inspected.sizePx,
      );
      const croppedHint = await cropImageRegion(
        input.imageBytes,
        inspected.mimeType,
        rectPx,
        {
          timeoutMs: remainingMs(),
          signal: controller.signal,
          imageCropper: deps.imageCropper,
          platform: deps.platform,
        },
      );
      if (croppedHint) {
        stage1SourceBytes = croppedHint.data;
        stage1SourceMime = croppedHint.mimeType;
        stage1FrameNorm = actualCropNorm;
      }
    }

    const compactedStage1 = await compactImageForVlm(stage1SourceBytes, stage1SourceMime, {
      maxBytes: VISUAL_GROUNDING_MAX_IMAGE_BYTES,
      timeoutMs: remainingMs(),
      signal: controller.signal,
      imageCompactor: deps.imageCompactor,
      platform: deps.platform,
    });

    if (controller.signal.aborted) {
      return makeError(
        "VISUAL_GROUNDING_TIMEOUT",
        `Visual grounding timed out before VLM Stage 1 after ${config.timeoutMs}ms`,
      );
    }

    const stage1 = await queryOpenAiCompatVlm({
      baseUrl: urlCheck.normalizedUrl,
      model,
      apiKey: resolvedApiKey,
      imageBytes: compactedStage1.data,
      mimeType: compactedStage1.mimeType,
      query: input.request.query,
      stage: 1,
      config,
      signal: controller.signal,
      fetchImpl,
    });

    totalMicroUsd += stage1.microUsd;
    if (totalMicroUsd > config.maxMicroUsdPerCall) {
      return makeError(
        "VISUAL_GROUNDING_BUDGET_EXCEEDED",
        `VISUAL_GROUNDING_BUDGET_EXCEEDED: VLM Stage 1 cost (${totalMicroUsd} microUsd) exceeded cap (${config.maxMicroUsdPerCall} microUsd).`,
        totalMicroUsd,
      );
    }

    if (!stage1.ok) {
      return makeError(stage1.errorCode, stage1.error, totalMicroUsd);
    }
    if (!stage1.parsed.found || !stage1.parsed.pointNorm) {
      return makeError(
        "VISUAL_GROUNDING_NOT_FOUND",
        `VISUAL_GROUNDING_NOT_FOUND: Target "${input.request.query}" was not found in screenshot.`,
        totalMicroUsd,
      );
    }
    if (stage1.parsed.confidence < config.minConfidence) {
      return makeError(
        "VISUAL_GROUNDING_LOW_CONFIDENCE",
        `VISUAL_GROUNDING_LOW_CONFIDENCE: VLM confidence ${stage1.parsed.confidence} is below threshold ${config.minConfidence}.`,
        totalMicroUsd,
      );
    }

    const stage1FullPointNorm = projectCropPointToFullFrame(
      stage1.parsed.pointNorm,
      stage1FrameNorm,
    );
    const stage1FullBoxNorm = stage1.parsed.boundingBoxNorm
      ? projectCropBoxToFullFrame(stage1.parsed.boundingBoxNorm, stage1FrameNorm)
      : undefined;

    // Stage 2: 2-Stage Crop-Zoom Refinement
    const wantsTwoStage =
      config.enableTwoStageCropZoom &&
      input.request.twoStageZoom !== false &&
      inspected.sizePx.width >= MIN_TWO_STAGE_IMAGE_DIMENSION_PX &&
      inspected.sizePx.height >= MIN_TWO_STAGE_IMAGE_DIMENSION_PX;

    const projectedStage2Cost = Math.max(minStageCost, stage1.microUsd);
    const canAffordStage2 = totalMicroUsd + projectedStage2Cost <= config.maxMicroUsdPerCall;

    if (wantsTwoStage && canAffordStage2 && remainingMs() >= MIN_TWO_STAGE_REMAINING_MS) {
      const cropNorm = computeCropWindowNorm(
        stage1FullPointNorm,
        DEFAULT_TWO_STAGE_CROP_WINDOW_FRACTION,
      );
      const { rectPx, actualCropNorm } = cropNormToPixelRect(cropNorm, inspected.sizePx);
      const croppedStage2 = await cropImageRegion(
        input.imageBytes,
        inspected.mimeType,
        rectPx,
        {
          timeoutMs: remainingMs(),
          signal: controller.signal,
          imageCropper: deps.imageCropper,
          platform: deps.platform,
        },
      );

      if (croppedStage2 && !controller.signal.aborted) {
        const compactedStage2 = await compactImageForVlm(
          croppedStage2.data,
          croppedStage2.mimeType,
          {
            maxBytes: VISUAL_GROUNDING_MAX_IMAGE_BYTES,
            timeoutMs: remainingMs(),
            signal: controller.signal,
            imageCompactor: deps.imageCompactor,
            platform: deps.platform,
          },
        );

        const stage2 = await queryOpenAiCompatVlm({
          baseUrl: urlCheck.normalizedUrl,
          model,
          apiKey: resolvedApiKey,
          imageBytes: compactedStage2.data,
          mimeType: compactedStage2.mimeType,
          query: input.request.query,
          stage: 2,
          config,
          signal: controller.signal,
          fetchImpl,
        });

        totalMicroUsd += stage2.microUsd;
        if (totalMicroUsd > config.maxMicroUsdPerCall) {
          return makeError(
            "VISUAL_GROUNDING_BUDGET_EXCEEDED",
            `VISUAL_GROUNDING_BUDGET_EXCEEDED: Cumulative 2-stage VLM cost (${totalMicroUsd} microUsd) exceeded cap (${config.maxMicroUsdPerCall} microUsd).`,
            totalMicroUsd,
          );
        }

        if (!stage2.ok) {
          return makeError(stage2.errorCode, stage2.error, totalMicroUsd);
        }
        if (!stage2.parsed.found || !stage2.parsed.pointNorm) {
          return makeError(
            "VISUAL_GROUNDING_NOT_FOUND",
            `VISUAL_GROUNDING_NOT_FOUND: Stage 2 crop refinement did not confirm target "${input.request.query}".`,
            totalMicroUsd,
          );
        }
        if (stage2.parsed.confidence < config.minConfidence) {
          return makeError(
            "VISUAL_GROUNDING_LOW_CONFIDENCE",
            `VISUAL_GROUNDING_LOW_CONFIDENCE: Stage 2 VLM confidence ${stage2.parsed.confidence} is below threshold ${config.minConfidence}.`,
            totalMicroUsd,
          );
        }

        const finalPointNorm = projectCropPointToFullFrame(stage2.parsed.pointNorm, actualCropNorm);
        const finalBoxNorm = stage2.parsed.boundingBoxNorm
          ? projectCropBoxToFullFrame(stage2.parsed.boundingBoxNorm, actualCropNorm)
          : stage1FullBoxNorm;

        const twoStageResult: VisualGroundingResult = {
          ok: true,
          backend: "vlm_two_stage_crop_zoom",
          pointNorm: finalPointNorm,
          pointLogical: normToLogicalPoint(finalPointNorm, logicalScreenSize),
          ...(finalBoxNorm ? { boundingBoxNorm: finalBoxNorm } : {}),
          confidence: stage2.parsed.confidence,
          ...(stage2.parsed.label ?? stage1.parsed.label
            ? { matchedText: stage2.parsed.label ?? stage1.parsed.label }
            : {}),
          durationMs: elapsedMs(),
          estimatedMicroUsd: totalMicroUsd,
          untrustedVisualHint: true,
          imageSizePx,
          logicalScreenSize,
          stage1PointNorm: stage1FullPointNorm,
          stage2CropBoxNorm: {
            x: round4(actualCropNorm.x),
            y: round4(actualCropNorm.y),
            width: round4(actualCropNorm.width),
            height: round4(actualCropNorm.height),
          },
          artifactId: input.request.artifactId,
        };
        return twoStageResult;
      }
    }

    const singleStageResult: VisualGroundingResult = {
      ok: true,
      backend: "vlm_single_stage",
      pointNorm: stage1FullPointNorm,
      pointLogical: normToLogicalPoint(stage1FullPointNorm, logicalScreenSize),
      ...(stage1FullBoxNorm ? { boundingBoxNorm: stage1FullBoxNorm } : {}),
      confidence: stage1.parsed.confidence,
      ...(stage1.parsed.label ? { matchedText: stage1.parsed.label } : {}),
      durationMs: elapsedMs(),
      estimatedMicroUsd: totalMicroUsd,
      untrustedVisualHint: true,
      imageSizePx,
      logicalScreenSize,
      artifactId: input.request.artifactId,
    };
    return singleStageResult;
  } finally {
    clearTimeout(timeoutTimer);
  }
}
