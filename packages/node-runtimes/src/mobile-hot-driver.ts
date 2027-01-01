import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLoopbackMobileHost,
  type MobileCuaDeviceInfo,
  type MobileCuaDeviceTransport,
  type MobileCuaImageSize,
  type MobileCuaScreenSize,
} from "@nous/protocol";
import { MobileCuaError } from "./mobile-cua-error.js";
import { AxeServeClient, resolveExternalAxeBinary } from "./mobile-drivers/ios-axe-external.js";
import { deriveWdaMjpegUrl, WdaMjpegFrameClient } from "./mobile-drivers/ios-wda-mjpeg.js";
import {
  detectIosLoopbackForwarder,
  IosCoreDeviceKeepAlive,
  startIosLoopbackForwarder,
  type DetectedIosLoopbackForwarder,
  type IosLoopbackForwardHandle,
} from "./mobile-drivers/ios-wifi-keepalive.js";
import { terminateChildProcessSafely } from "./mobile-drivers/shared.js";
import {
  findExecutableOnPath,
  killProcessTree,
  sanitizeSubprocessEnv,
} from "./platform/process-tree.js";

export * from "./mobile-drivers/ios-axe-external.js";
export * from "./mobile-drivers/ios-wda-mjpeg.js";
export * from "./mobile-drivers/ios-wifi-keepalive.js";

const DEFAULT_HOT_HTTP_TIMEOUT_MS = 10_000;
const MAX_CLI_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MOBILE_CUA_INLINE_IMAGE_MAX_BYTES = 512 * 1024;

/**
 * Pure-TS zero-dependency PNG IHDR and JPEG SOF0/SOF1/SOF2 pixel-dimension inspector.
 */
export function inspectMobileImageDimensions(
  data: Buffer,
  mimeType: "image/png" | "image/jpeg",
): MobileCuaImageSize | undefined {
  if (mimeType === "image/png") {
    if (
      data.byteLength >= 24 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47
    ) {
      const width = data.readUInt32BE(16);
      const height = data.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return undefined;
  }
  if (data.byteLength >= 4 && data[0] === 0xff && data[1] === 0xd8) {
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
        if (width > 0 && height > 0) return { width, height };
      }
      offset += segLen;
    }
  }
  return undefined;
}

/**
 * Infers iOS logical-point screen size from raw pre-resize physical screenshot dimensions
 * when `idb ui describe-all` is unavailable or yields no root `Application` frame.
 * Handles 3x Retina iPhones (e.g. 1206x2622 -> 402x874), 2x Retina iPhones (750x1334 -> 375x667),
 * and 2x Retina iPads (e.g. 1668x2388 -> 834x1194) in both portrait and landscape orientations.
 */
export function inferIosLogicalScreenSizeFromPhysicalPixels(
  physicalSize: MobileCuaImageSize,
  deviceName?: string,
): MobileCuaScreenSize {
  const shortSide = Math.min(physicalSize.width, physicalSize.height);
  const longSide = Math.max(physicalSize.width, physicalSize.height);
  const isIpad = typeof deviceName === "string" && /\bipad\b/i.test(deviceName);

  let scale = 1;
  if (isIpad) {
    scale = shortSide >= 1400 ? 2 : 1;
  } else if (shortSide >= 1440 && longSide / Math.max(1, shortSide) < 1.65) {
    scale = 2;
  } else if (shortSide >= 1080) {
    scale = 3;
  } else if (shortSide >= 640) {
    scale = 2;
  }

  return {
    width: Math.max(1, Math.round(physicalSize.width / scale)),
    height: Math.max(1, Math.round(physicalSize.height / scale)),
    density: scale,
  };
}
const BLOCKED_OPEN_URL_SCHEMES = new Set([
  "file:",
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "about:",
]);

/**
 * Fail-closed loopback-only URL validator for Mobile CUA hot HTTP drivers
 * (iOS WebDriverAgent / Android UiAutomator2 HTTP).
 * Rejects any remote/non-loopback host, non-http(s) scheme, or embedded credentials (SSRF guard).
 */
export function assertLoopbackMobileDriverUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not be empty",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Invalid mobile CUA hot driver URL: "${trimmed}"`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Unsupported mobile CUA driver protocol "${parsed.protocol}"; only http:// or https:// on loopback is allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not contain embedded credentials",
    );
  }
  if (!isLoopbackMobileHost(parsed.hostname)) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Refusing non-loopback mobile CUA driver URL host "${parsed.hostname}"; only 127.0.0.1, [::1], or localhost are allowed`,
    );
  }
  return parsed;
}

/**
 * Validates URLs passed to `open_url` mobile actions, rejecting dangerous local/script schemes.
 */
export function assertSafeMobileOpenUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "open_url requires a valid single-line URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MobileCuaError("UNSUPPORTED_ACTION", `Invalid URL for open_url: "${trimmed}"`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (BLOCKED_OPEN_URL_SCHEMES.has(proto)) {
    throw new MobileCuaError(
      "UNSUPPORTED_ACTION",
      `Refusing unsafe URL scheme "${proto}" in mobile open_url`,
    );
  }
  return trimmed;
}

/**
 * WebDriver Unicode PUA keycodes accepted by iOS WebDriverAgent `/wda/keys`.
 */
export const WDA_WEBDRIVER_KEYCODES: Readonly<Record<string, string>> = Object.freeze({
  backspace: "\uE003",
  delete: "\uE003",
  tab: "\uE004",
  clear: "\uE005",
  return: "\uE006",
  enter: "\uE007",
  escape: "\uE00C",
  esc: "\uE00C",
  space: " ",
  left: "\uE012",
  up: "\uE013",
  right: "\uE014",
  down: "\uE015",
  forward_delete: "\uE017",
});

export type MobileImageTranscodeFn = (
  data: Buffer,
  mimeType: "image/png" | "image/jpeg",
  opts: {
    format: "jpeg" | "png";
    quality?: number;
    maxWidth?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
) => Promise<{ data: Buffer; mimeType: "image/png" | "image/jpeg" } | null>;

/**
 * Cross-platform best-effort image transcoding & resizing using host-installed CLI tools
 * (`sips` on macOS, `magick` / `convert` / `ffmpeg` / `python3` Pillow across Linux/Windows/macOS),
 * with zero shell interpolation and unconditional temporary directory cleanup.
 */
export async function transcodeMobileImageWithHostTool(
  data: Buffer,
  sourceMimeType: "image/png" | "image/jpeg",
  opts: {
    format: "jpeg" | "png";
    quality?: number;
    maxWidth?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
    findOnPath?: (bin: string) => string | null;
    runSubprocess?: typeof runSafeMobileSubprocess;
  },
): Promise<{ data: Buffer; mimeType: "image/png" | "image/jpeg" } | null> {
  const platform = opts.platform ?? process.platform;
  const findBin = opts.findOnPath ?? findExecutableOnPath;
  const runSub = opts.runSubprocess ?? runSafeMobileSubprocess;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const clampedQuality =
    typeof opts.quality === "number" && Number.isFinite(opts.quality)
      ? Math.max(30, Math.min(95, Math.round(opts.quality)))
      : 78;
  const targetWidth =
    typeof opts.maxWidth === "number" && Number.isFinite(opts.maxWidth) && opts.maxWidth > 0
      ? Math.round(opts.maxWidth)
      : undefined;

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-mobile-img-")));
  const inExt = sourceMimeType === "image/jpeg" ? "jpg" : "png";
  const outExt = opts.format === "jpeg" ? "jpg" : "png";
  const inPath = join(workDir, `in.${inExt}`);
  const outPath = join(workDir, `out.${outExt}`);
  const outMime: "image/png" | "image/jpeg" = opts.format === "jpeg" ? "image/jpeg" : "image/png";

  try {
    writeFileSync(inPath, data);

    // 1. macOS native `sips`
    if (platform === "darwin") {
      const sipsBin = findBin("sips");
      if (sipsBin) {
        const args: string[] = ["-s", "format", opts.format];
        if (opts.format === "jpeg") {
          args.push("-s", "formatOptions", String(clampedQuality));
        }
        if (targetWidth !== undefined) {
          args.push("--resampleWidth", String(targetWidth));
        }
        args.push(inPath, "--out", outPath);
        const res = await runSub(sipsBin, args, { timeoutMs, signal: opts.signal }).catch(() => null);
        if (res && res.exitCode === 0 && existsSync(outPath)) {
          const buf = readFileSync(outPath);
          if (buf.byteLength > 0) return { data: buf, mimeType: outMime };
        }
      }
    }

    // 2. ImageMagick (`magick` or `convert`)
    const magickBin = findBin("magick") ?? (platform !== "win32" ? findBin("convert") : null);
    if (magickBin) {
      const args: string[] = [inPath];
      if (targetWidth !== undefined) {
        args.push("-resize", `${targetWidth}x>`);
      }
      if (opts.format === "jpeg") {
        args.push("-quality", String(clampedQuality), `jpeg:${outPath}`);
      } else {
        args.push(`png:${outPath}`);
      }
      const res = await runSub(magickBin, args, { timeoutMs, signal: opts.signal }).catch(() => null);
      if (res && res.exitCode === 0 && existsSync(outPath)) {
        const buf = readFileSync(outPath);
        if (buf.byteLength > 0) return { data: buf, mimeType: outMime };
      }
    }

    // 3. `ffmpeg`
    const ffmpegBin = findBin("ffmpeg");
    if (ffmpegBin) {
      const args: string[] = ["-y", "-loglevel", "error", "-i", inPath];
      if (targetWidth !== undefined) {
        args.push("-vf", `scale='min(${targetWidth},iw)':-2`);
      }
      if (opts.format === "jpeg") {
        // Map JPEG quality 30..95 -> ffmpeg qscale 2..20 (lower is higher quality)
        const qscale = Math.max(2, Math.min(20, Math.round(2 + ((95 - clampedQuality) / 65) * 18)));
        args.push("-frames:v", "1", "-q:v", String(qscale), outPath);
      } else {
        args.push("-frames:v", "1", outPath);
      }
      const res = await runSub(ffmpegBin, args, { timeoutMs, signal: opts.signal }).catch(() => null);
      if (res && res.exitCode === 0 && existsSync(outPath)) {
        const buf = readFileSync(outPath);
        if (buf.byteLength > 0) return { data: buf, mimeType: outMime };
      }
    }

    // 4. `python3` + Pillow (safe argv, zero shell interpolation)
    const pythonBin = findBin("python3");
    if (pythonBin) {
      const pyScript = [
        "import sys",
        "from PIL import Image",
        "inp, outp, fmt, q, maxw = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])",
        "im = Image.open(inp)",
        "if maxw > 0 and im.width > maxw:",
        "    nh = max(1, round(im.height * maxw / im.width))",
        "    im = im.resize((maxw, nh), Image.Resampling.LANCZOS)",
        "if fmt == 'jpeg':",
        "    if im.mode not in ('RGB', 'L'): im = im.convert('RGB')",
        "    im.save(outp, format='JPEG', quality=q, optimize=True)",
        "else:",
        "    im.save(outp, format='PNG', optimize=True)",
      ].join("\n");
      const res = await runSub(
        pythonBin,
        ["-c", pyScript, inPath, outPath, opts.format, String(clampedQuality), String(targetWidth ?? 0)],
        { timeoutMs, signal: opts.signal },
      ).catch(() => null);
      if (res && res.exitCode === 0 && existsSync(outPath)) {
        const buf = readFileSync(outPath);
        if (buf.byteLength > 0) return { data: buf, mimeType: outMime };
      }
    }

    return null;
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

/**
 * Shared cross-platform screenshot formatter and progressive `<= 512 KiB` JPEG compactor
 * honoring `format`, `quality`, `maxWidth`, and `inlineImage` across Android (`adb_wire` &
 * `android_hot_http`), iOS WDA (`ios_wda_http`), and HarmonyOS (`harmony_hdc`).
 */
export async function compactMobileScreenshotBuffer(
  rawData: Buffer,
  rawMimeType: "image/png" | "image/jpeg",
  opts: {
    format?: "jpeg" | "png";
    quality?: number;
    maxWidth?: number;
    inlineImage?: boolean;
    maxInlineBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    transcode?: MobileImageTranscodeFn;
  } = {},
): Promise<{
  data: Buffer;
  mimeType: "image/png" | "image/jpeg";
  rawImageSizePx?: MobileCuaImageSize;
}> {
  const effectiveRawMime: "image/png" | "image/jpeg" =
    rawData.byteLength >= 4 &&
    rawData[0] === 0x89 &&
    rawData[1] === 0x50 &&
    rawData[2] === 0x4e &&
    rawData[3] === 0x47
      ? "image/png"
      : rawData.byteLength >= 2 && rawData[0] === 0xff && rawData[1] === 0xd8
        ? "image/jpeg"
        : rawMimeType;
  const rawImageSizePx = inspectMobileImageDimensions(rawData, effectiveRawMime);
  const requestedFormat = opts.format ?? (effectiveRawMime === "image/jpeg" ? "jpeg" : "png");
  const allowInlineCompaction = opts.inlineImage !== false;
  const maxInlineBytes = Math.max(
    64 * 1024,
    opts.maxInlineBytes ?? MOBILE_CUA_INLINE_IMAGE_MAX_BYTES,
  );
  const requestedMaxWidth =
    typeof opts.maxWidth === "number" && Number.isFinite(opts.maxWidth) && opts.maxWidth > 0
      ? Math.round(opts.maxWidth)
      : undefined;
  const requestedQuality =
    typeof opts.quality === "number" && Number.isFinite(opts.quality)
      ? Math.max(30, Math.min(95, Math.round(opts.quality)))
      : undefined;

  const transcode: MobileImageTranscodeFn =
    opts.transcode ??
    ((buf, mime, tOpts) =>
      transcodeMobileImageWithHostTool(buf, mime, {
        ...tOpts,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      }));

  let currentData = rawData;
  let currentMime = effectiveRawMime;

  const needsResize =
    requestedMaxWidth !== undefined &&
    (rawImageSizePx ? rawImageSizePx.width > requestedMaxWidth : true);
  const needsFormatConvert =
    (requestedFormat === "jpeg" && effectiveRawMime !== "image/jpeg") ||
    (requestedFormat === "png" && effectiveRawMime !== "image/png");

  if (needsFormatConvert || needsResize || (requestedFormat === "jpeg" && requestedQuality !== undefined)) {
    const transformed = await transcode(rawData, effectiveRawMime, {
      format: requestedFormat,
      ...(requestedFormat === "jpeg" ? { quality: requestedQuality ?? 80 } : {}),
      ...(needsResize ? { maxWidth: requestedMaxWidth } : {}),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    }).catch(() => null);
    if (transformed && transformed.data.byteLength > 0) {
      currentData = transformed.data;
      currentMime = transformed.mimeType;
    }
  }

  // Progressive <= 512 KiB JPEG compaction when inlineImage is enabled (default true)
  if (allowInlineCompaction && currentData.byteLength > maxInlineBytes) {
    const rawWidth = rawImageSizePx?.width;
    const capWidth = (target: number): number | undefined => {
      const bounded =
        requestedMaxWidth !== undefined ? Math.min(requestedMaxWidth, target) : target;
      if (rawWidth !== undefined) {
        return rawWidth > bounded ? bounded : undefined;
      }
      return bounded;
    };
    const attempts: Array<{ maxW: number; quality: number }> = [
      { maxW: requestedMaxWidth ?? 900, quality: requestedQuality ?? 78 },
      { maxW: 720, quality: Math.min(requestedQuality ?? 70, 68) },
      { maxW: 540, quality: 55 },
      { maxW: 420, quality: 45 },
    ];
    let bestData = currentData;
    let bestMime = currentMime;
    for (const attempt of attempts) {
      const compacted = await transcode(rawData, effectiveRawMime, {
        format: "jpeg",
        quality: attempt.quality,
        maxWidth: capWidth(attempt.maxW),
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      }).catch(() => null);
      if (compacted && compacted.data.byteLength > 0) {
        if (bestMime !== "image/jpeg" || compacted.data.byteLength < bestData.byteLength) {
          bestData = compacted.data;
          bestMime = compacted.mimeType;
        }
        if (compacted.data.byteLength <= maxInlineBytes) {
          break;
        }
      }
    }
    currentData = bestData;
    currentMime = bestMime;
  }

  return {
    data: currentData,
    mimeType: currentMime,
    ...(rawImageSizePx ? { rawImageSizePx } : {}),
  };
}

export interface LoopbackHttpClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
}

export const DEFAULT_WDA_SNAPSHOT_MAX_DEPTH = 40;
export const DEFAULT_WDA_WINDOW_SIZE_CACHE_TTL_MS = 30_000;
export const DEFAULT_WDA_MJPEG_GRAB_TIMEOUT_MS = 450;

export interface WdaHttpClientOptions extends LoopbackHttpClientOptions {
  /** Explicit loopback WDA MJPEG URL (e.g. `http://127.0.0.1:9100`), or `false` to disable MJPEG fast screenshots. */
  mjpegUrl?: string | false;
  /** Explicitly enable/disable MJPEG fast screenshot path (`wdaPort + 1000` default for standard WDA ports `8100..8199`). */
  enableMjpegScreenshots?: boolean;
  /** Timeout (ms) for MJPEG grab before falling back cleanly to `GET /screenshot` (default 450ms). */
  mjpegTimeoutMs?: number;
  /** Idle TTL (ms) for closing the MJPEG stream when unused (default 15_000ms). */
  mjpegIdleTtlMs?: number;
  /** Optional pre-constructed `WdaMjpegFrameClient` instance. */
  mjpegClient?: WdaMjpegFrameClient;
  /** Default WDA `snapshotMaxDepth` setting applied per session (default `40`; pass `false` to disable). */
  snapshotMaxDepth?: number | false;
  /** Cache TTL (ms) for `windowSize()` lookups (default 30_000ms; `0` disables caching). */
  windowSizeCacheTtlMs?: number;
  /** Optional clock override for deterministic cache tests. */
  now?: () => number;
}

export interface WdaActiveAppInfo {
  bundleId?: string;
  name?: string;
  pid?: number;
}

interface HttpJsonResponse {
  status: number;
  json: Record<string, unknown>;
}

async function fetchLoopbackJson(
  url: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    body?: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
    fetchImpl: typeof fetch;
  },
): Promise<HttpJsonResponse> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(init.signal?.reason);
  if (init.signal) {
    if (init.signal.aborted) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile hot driver request aborted");
    }
    init.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("timeout")), init.timeoutMs);
  timer.unref?.();

  try {
    const res = await init.fetchImpl(url, {
      method: init.method,
      headers: init.body ? { "content-type": "application/json" } : undefined,
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        } else {
          json = { value: parsed };
        }
      } catch {
        json = { value: text };
      }
    }
    return { status: res.status, json };
  } catch (err) {
    if (err instanceof MobileCuaError) throw err;
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Loopback hot driver request failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onAbort);
  }
}

function isWdaUnhandledEndpointResponse(res: HttpJsonResponse): boolean {
  const parts: string[] = [];
  if (typeof res.json.error === "string") parts.push(res.json.error);
  if (typeof res.json.message === "string") parts.push(res.json.message);
  const val = res.json.value;
  if (typeof val === "string") {
    parts.push(val);
  } else if (val && typeof val === "object" && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    if (typeof rec.error === "string") parts.push(rec.error);
    if (typeof rec.message === "string") parts.push(rec.message);
  }
  const lower = parts.join(" ").toLowerCase();
  return lower.includes("unhandled endpoint") || lower.includes("unknown command");
}

function isWdaInvalidSessionResponse(res: HttpJsonResponse): boolean {
  if (isWdaUnhandledEndpointResponse(res)) return false;
  if (res.status === 404) return true;
  const val = res.json.value;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    const errStr = `${String(rec.error ?? "")} ${String(rec.message ?? "")}`.toLowerCase();
    if (errStr.includes("invalid session") || errStr.includes("session does not exist")) {
      return true;
    }
  }
  return false;
}

/**
 * Loopback-only HTTP client for iOS WebDriverAgent (`ios_wda_http`).
 * Works uniformly across both iOS Simulators and iOS Real Devices (via loopback port forwarding).
 * Reuses a cached WDA session, applies `snapshotMaxDepth` (default 40), caches `windowSize`,
 * optionally reads fast JPEG frames from WDA's loopback MJPEG stream (`:9100`) with seamless
 * `GET /screenshot` fallback, and automatically re-creates expired sessions once on 404.
 */
export class WdaHttpClient {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly mjpegClient: WdaMjpegFrameClient | null;
  private readonly mjpegTimeoutMs: number;
  private readonly snapshotMaxDepth: number | false;
  private readonly windowSizeCacheTtlMs: number;
  private readonly now: () => number;

  private sessionId: string | null = null;
  private snapshotMaxDepthAppliedSessionId: string | null = null;
  private cachedWindowSize: { size: MobileCuaScreenSize; cachedAt: number } | null = null;

  constructor(opts: WdaHttpClientOptions) {
    const parsed = assertLoopbackMobileDriverUrl(opts.baseUrl);
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.defaultTimeoutMs = Math.max(250, opts.defaultTimeoutMs ?? DEFAULT_HOT_HTTP_TIMEOUT_MS);
    this.mjpegTimeoutMs = Math.max(80, opts.mjpegTimeoutMs ?? DEFAULT_WDA_MJPEG_GRAB_TIMEOUT_MS);
    this.snapshotMaxDepth =
      opts.snapshotMaxDepth === false
        ? false
        : typeof opts.snapshotMaxDepth === "number" &&
            Number.isFinite(opts.snapshotMaxDepth) &&
            opts.snapshotMaxDepth > 0
          ? Math.round(opts.snapshotMaxDepth)
          : DEFAULT_WDA_SNAPSHOT_MAX_DEPTH;
    this.windowSizeCacheTtlMs = Math.max(
      0,
      opts.windowSizeCacheTtlMs ?? DEFAULT_WDA_WINDOW_SIZE_CACHE_TTL_MS,
    );
    this.now = opts.now ?? (() => Date.now());

    if (opts.mjpegClient) {
      this.mjpegClient = opts.mjpegClient;
    } else if (opts.mjpegUrl === false || opts.enableMjpegScreenshots === false) {
      this.mjpegClient = null;
    } else if (typeof opts.mjpegUrl === "string") {
      this.mjpegClient = new WdaMjpegFrameClient({
        mjpegUrl: opts.mjpegUrl,
        idleTtlMs: opts.mjpegIdleTtlMs,
        defaultTimeoutMs: this.mjpegTimeoutMs,
        now: this.now,
      });
    } else {
      const basePort = parsed.port
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol === "https:"
          ? 443
          : 80;
      const shouldAutoDerive =
        opts.enableMjpegScreenshots === true || (basePort >= 8100 && basePort <= 8199);
      this.mjpegClient = shouldAutoDerive
        ? new WdaMjpegFrameClient({
            mjpegUrl: deriveWdaMjpegUrl(this.baseUrl),
            idleTtlMs: opts.mjpegIdleTtlMs,
            defaultTimeoutMs: this.mjpegTimeoutMs,
            now: this.now,
          })
        : null;
    }
  }

  public getCachedSessionId(): string | null {
    return this.sessionId;
  }

  public getMjpegClient(): WdaMjpegFrameClient | null {
    return this.mjpegClient;
  }

  public invalidateWindowSizeCache(): void {
    this.cachedWindowSize = null;
  }

  public clearSession(): void {
    this.sessionId = null;
    this.snapshotMaxDepthAppliedSessionId = null;
    this.cachedWindowSize = null;
  }

  public dispose(): void {
    this.mjpegClient?.disconnect();
    this.clearSession();
  }

  private async requestRaw(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HttpJsonResponse> {
    return fetchLoopbackJson(`${this.baseUrl}${path}`, {
      method,
      body,
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
      fetchImpl: this.fetchImpl,
    });
  }

  public async status(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{
    ready: boolean;
    osVersion?: string;
    device?: string;
    sessionId?: string;
  }> {
    const res = await this.requestRaw("/status", "GET", undefined, opts);
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `WDA /status returned HTTP ${res.status}`);
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    const osInfo = (val.os as Record<string, unknown> | undefined) ?? {};
    const sid =
      typeof res.json.sessionId === "string" && res.json.sessionId.trim()
        ? res.json.sessionId.trim()
        : typeof val.sessionId === "string" && val.sessionId.trim()
          ? val.sessionId.trim()
          : undefined;
    if (sid && !this.sessionId) {
      this.sessionId = sid;
    }
    return {
      ready: val.ready !== false && val.state !== "error",
      ...(typeof osInfo.version === "string" ? { osVersion: osInfo.version } : {}),
      ...(typeof val.device === "string" ? { device: val.device } : {}),
      ...(sid ? { sessionId: sid } : {}),
    };
  }

  private async applySnapshotMaxDepthForSession(
    sid: string,
    maxDepth: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    try {
      // Use requestRaw directly so a 404 on minimal mocks without /appium/settings never clears sessionId
      const res = await this.requestRaw(
        `/session/${encodeURIComponent(sid)}/appium/settings`,
        "POST",
        { settings: { snapshotMaxDepth: maxDepth } },
        opts,
      );
      this.snapshotMaxDepthAppliedSessionId = sid;
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  public async updateSettings(
    settings: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/appium/settings", "POST", { settings }, opts);
  }

  public async applySnapshotMaxDepth(
    maxDepth?: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    const resolvedDepth =
      typeof maxDepth === "number" && Number.isFinite(maxDepth) && maxDepth > 0
        ? Math.round(maxDepth)
        : this.snapshotMaxDepth === false
          ? DEFAULT_WDA_SNAPSHOT_MAX_DEPTH
          : this.snapshotMaxDepth;
    const sid = await this.ensureSession(opts);
    return this.applySnapshotMaxDepthForSession(sid, resolvedDepth, opts);
  }

  public async ensureSession(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const res = await this.requestRaw("/session", "POST", { capabilities: {} }, opts);
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `WDA POST /session failed with HTTP ${res.status}`,
      );
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    const sid =
      (typeof res.json.sessionId === "string" && res.json.sessionId.trim()) ||
      (typeof val.sessionId === "string" && val.sessionId.trim()) ||
      "";
    if (!sid) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "WDA POST /session returned no sessionId");
    }
    this.sessionId = sid;
    this.cachedWindowSize = null;
    if (this.snapshotMaxDepth !== false) {
      await this.applySnapshotMaxDepthForSession(sid, this.snapshotMaxDepth, opts);
    }
    return sid;
  }

  private async requestWithSessionRecovery(
    pathSuffix: string,
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HttpJsonResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sid = await this.ensureSession(opts);
      const res = await this.requestRaw(
        `/session/${encodeURIComponent(sid)}${pathSuffix}`,
        method,
        body,
        opts,
      );
      if (isWdaInvalidSessionResponse(res) && attempt === 0) {
        this.clearSession();
        continue;
      }
      return res;
    }
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `WDA session recovery failed for ${pathSuffix}`);
  }

  private assertOkResponse(
    res: HttpJsonResponse,
    method: "GET" | "POST" | "DELETE",
    pathSuffix: string,
  ): HttpJsonResponse {
    if (res.status < 200 || res.status >= 300) {
      const val = res.json.value;
      const msg =
        typeof val === "string" && val.trim().length > 0
          ? val.trim()
          : val &&
              typeof val === "object" &&
              !Array.isArray(val) &&
              typeof (val as Record<string, unknown>).message === "string"
            ? String((val as Record<string, unknown>).message)
            : `WDA ${method} ${pathSuffix} failed with HTTP ${res.status}`;
      throw new MobileCuaError("DRIVER_UNAVAILABLE", msg);
    }
    return res;
  }

  private async withSessionRequest(
    pathSuffix: string,
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HttpJsonResponse> {
    const res = await this.requestWithSessionRecovery(pathSuffix, method, body, opts);
    return this.assertOkResponse(res, method, pathSuffix);
  }

  public async source(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    snapshotMaxDepth?: number;
  }): Promise<string | unknown> {
    const requestedDepth =
      typeof opts?.snapshotMaxDepth === "number" &&
      Number.isFinite(opts.snapshotMaxDepth) &&
      opts.snapshotMaxDepth > 0
        ? Math.round(opts.snapshotMaxDepth)
        : undefined;
    if (requestedDepth !== undefined) {
      const sid = await this.ensureSession(opts);
      await this.applySnapshotMaxDepthForSession(sid, requestedDepth, opts);
    } else if (
      this.sessionId &&
      this.snapshotMaxDepth !== false &&
      this.snapshotMaxDepthAppliedSessionId !== this.sessionId
    ) {
      await this.applySnapshotMaxDepthForSession(this.sessionId, this.snapshotMaxDepth, opts);
    }

    // Prefer session-less /source when available, falling back to /session/:id/source
    const direct = await this.requestRaw("/source", "GET", undefined, opts);
    if (direct.status >= 200 && direct.status < 300 && direct.json.value !== undefined) {
      return direct.json.value;
    }
    const res = await this.withSessionRequest("/source", "GET", undefined, opts);
    return res.json.value;
  }

  /**
   * Captures a screenshot buffer, preferring WDA's loopback MJPEG stream (`:9100`, 50-150ms)
   * when configured and falling back transparently to synchronous `GET /screenshot` on error/timeout.
   */
  public async screenshotBuffer(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    preferMjpeg?: boolean;
  }): Promise<{ data: Buffer; mimeType: "image/jpeg" | "image/png"; source: "mjpeg" | "http" }> {
    if (this.mjpegClient && opts?.preferMjpeg !== false) {
      try {
        const mjpegTimeout = Math.min(opts?.timeoutMs ?? this.defaultTimeoutMs, this.mjpegTimeoutMs);
        const jpeg = await this.mjpegClient.getLatestFrame({
          timeoutMs: mjpegTimeout,
          signal: opts?.signal,
        });
        if (jpeg.byteLength > 0) {
          return { data: jpeg, mimeType: "image/jpeg", source: "mjpeg" };
        }
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        // Seamless fallback to synchronous GET /screenshot below
      }
    }

    const direct = await this.requestRaw("/screenshot", "GET", undefined, opts);
    if (
      direct.status >= 200 &&
      direct.status < 300 &&
      typeof direct.json.value === "string" &&
      direct.json.value.length > 0
    ) {
      const data = Buffer.from(direct.json.value, "base64");
      const mimeType: "image/jpeg" | "image/png" =
        data.byteLength >= 2 && data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : "image/png";
      return { data, mimeType, source: "http" };
    }
    const res = await this.withSessionRequest("/screenshot", "GET", undefined, opts);
    if (typeof res.json.value !== "string" || res.json.value.length === 0) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "WDA /screenshot returned empty image payload");
    }
    const data = Buffer.from(res.json.value, "base64");
    const mimeType: "image/jpeg" | "image/png" =
      data.byteLength >= 2 && data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : "image/png";
    return { data, mimeType, source: "http" };
  }

  public async screenshot(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    preferMjpeg?: boolean;
  }): Promise<string> {
    const res = await this.screenshotBuffer(opts);
    return res.data.toString("base64");
  }

  public async activeAppInfo(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<WdaActiveAppInfo> {
    const res = await this.requestRaw("/wda/activeAppInfo", "GET", undefined, opts);
    if (res.status < 200 || res.status >= 300) {
      return {};
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    return {
      ...(typeof val.bundleId === "string" && val.bundleId.trim()
        ? { bundleId: val.bundleId.trim() }
        : {}),
      ...(typeof val.name === "string" && val.name.trim() ? { name: val.name.trim() } : {}),
      ...(typeof val.pid === "number" && Number.isInteger(val.pid) ? { pid: val.pid } : {}),
    };
  }

  public async setOrientation(
    orientation: "PORTRAIT" | "LANDSCAPE",
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/orientation", "POST", { orientation }, opts);
    this.invalidateWindowSizeCache();
  }

  public async windowSize(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    forceRefresh?: boolean;
  }): Promise<MobileCuaScreenSize | undefined> {
    if (
      !opts?.forceRefresh &&
      this.windowSizeCacheTtlMs > 0 &&
      this.cachedWindowSize &&
      this.now() - this.cachedWindowSize.cachedAt < this.windowSizeCacheTtlMs
    ) {
      return { ...this.cachedWindowSize.size };
    }
    try {
      const res = await this.withSessionRequest("/window/size", "GET", undefined, opts);
      const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
      const width = Number(val.width);
      const height = Number(val.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        const size: MobileCuaScreenSize = { width: Math.round(width), height: Math.round(height) };
        if (this.windowSizeCacheTtlMs > 0) {
          this.cachedWindowSize = { size, cachedAt: this.now() };
        }
        return size;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  public async tap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const res = await this.requestWithSessionRecovery("/wda/tap", "POST", { x, y }, opts);
    if (res.status >= 200 && res.status < 300) {
      return;
    }
    if (res.status === 404 || isWdaUnhandledEndpointResponse(res)) {
      await this.withSessionRequest("/wda/tap/0", "POST", { x, y }, opts);
      return;
    }
    this.assertOkResponse(res, "POST", "/wda/tap");
  }

  public async doubleTap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/doubleTap", "POST", { x, y }, opts);
  }

  public async longPress(
    x: number,
    y: number,
    durationMs = 800,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const duration = Math.max(0.1, Math.min(5, durationMs / 1000));
    await this.withSessionRequest("/wda/touchAndHold", "POST", { x, y, duration }, opts);
  }

  public async swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 300,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const duration = Math.max(0.05, Math.min(5, durationMs / 1000));
    await this.withSessionRequest(
      "/wda/dragfromtoforduration",
      "POST",
      { fromX, fromY, toX, toY, duration },
      opts,
    );
  }

  public async typeText(
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/keys", "POST", { value: Array.from(text) }, opts);
  }

  /**
   * Sends a named key or single character via WebDriverAgent, translating special key names
   * (`backspace`, `escape`, `tab`, `enter`, `return`, arrows) into W3C WebDriver PUA keycodes
   * instead of typing literal words.
   */
  public async pressKey(
    rawKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const trimmed = rawKey.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed) {
      throw new MobileCuaError("UNSUPPORTED_ACTION", "WDA pressKey requires a non-empty key");
    }
    if (lower === "home") {
      await this.pressButton("home", opts);
      return;
    }
    if (lower === "volume_up" || lower === "volumeup") {
      await this.pressButton("volumeUp", opts);
      return;
    }
    if (lower === "volume_down" || lower === "volumedown") {
      await this.pressButton("volumeDown", opts);
      return;
    }
    const mapped = WDA_WEBDRIVER_KEYCODES[lower];
    if (mapped !== undefined) {
      await this.withSessionRequest("/wda/keys", "POST", { value: [mapped] }, opts);
      return;
    }
    if ([...trimmed].length === 1) {
      await this.withSessionRequest("/wda/keys", "POST", { value: [trimmed] }, opts);
      return;
    }
    throw new MobileCuaError("UNSUPPORTED_ACTION", `Unknown iOS WDA key "${rawKey}"`);
  }

  public async pressButton(
    name: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/pressButton", "POST", { name }, opts);
  }

  public async launchApp(
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/apps/launch", "POST", { bundleId }, opts);
  }

  public async terminateApp(
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/apps/terminate", "POST", { bundleId }, opts);
  }

  public async openUrl(
    url: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const safeUrl = assertSafeMobileOpenUrl(url);
    await this.withSessionRequest("/url", "POST", { url: safeUrl }, opts);
  }
}

/**
 * Loopback-only HTTP JSON client for an Android on-device UiAutomator2/Accessibility hot server
 * (`android_hot_http`) forwarded onto loopback (`127.0.0.1` / `[::1]` / `localhost`).
 */
export class AndroidHotHttpClient {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(opts: LoopbackHttpClientOptions) {
    const parsed = assertLoopbackMobileDriverUrl(opts.baseUrl);
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.defaultTimeoutMs = Math.max(250, opts.defaultTimeoutMs ?? DEFAULT_HOT_HTTP_TIMEOUT_MS);
  }

  private async request(
    path: string,
    method: "GET" | "POST",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const res = await fetchLoopbackJson(`${this.baseUrl}${path}`, {
      method,
      body,
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
      fetchImpl: this.fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Android hot HTTP ${method} ${path} failed with HTTP ${res.status}`,
      );
    }
    return res.json;
  }

  public async status(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{
    ready: boolean;
    screenSize?: MobileCuaScreenSize;
    foregroundApp?: string;
  }> {
    const json = await this.request("/status", "GET", undefined, opts);
    const width = Number((json.screenSize as Record<string, unknown> | undefined)?.width ?? json.width);
    const height = Number(
      (json.screenSize as Record<string, unknown> | undefined)?.height ?? json.height,
    );
    return {
      ready: json.ready !== false && json.ok !== false,
      ...(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
        ? { screenSize: { width: Math.round(width), height: Math.round(height) } }
        : {}),
      ...(typeof json.foregroundApp === "string" && json.foregroundApp.trim()
        ? { foregroundApp: json.foregroundApp.trim() }
        : {}),
    };
  }

  public async hierarchy(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ xml?: string; nodes?: unknown; foregroundApp?: string }> {
    const json = await this.request("/hierarchy", "GET", undefined, opts);
    return {
      ...(typeof json.xml === "string" ? { xml: json.xml } : {}),
      ...(json.nodes !== undefined ? { nodes: json.nodes } : {}),
      ...(typeof json.foregroundApp === "string" ? { foregroundApp: json.foregroundApp } : {}),
    };
  }

  public async screenshot(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ base64: string; mimeType: "image/png" | "image/jpeg" }> {
    const json = await this.request("/screenshot", "GET", undefined, opts);
    const base64 = typeof json.base64 === "string" ? json.base64 : typeof json.value === "string" ? json.value : "";
    if (!base64) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Android hot /screenshot returned empty payload");
    }
    const mimeType = json.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
    return { base64, mimeType };
  }

  public async foreground(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const json = await this.request("/foreground", "GET", undefined, opts);
    const app = json.foregroundApp ?? json.packageName ?? json.appId;
    return typeof app === "string" && app.trim().length > 0 ? app.trim() : undefined;
  }

  public async action(
    payload: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    return this.request("/action", "POST", payload, opts);
  }
}

export interface SafeSubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Builds a sanitized subprocess environment for local mobile CLI tools (`xcrun`, `idb`, `adb`).
 * On macOS (`darwin`), strips stale/nonexistent `SDKROOT` values that can break `xcrun` / `idb`
 * or trigger macOS "Install Command Line Developer Tools" GUI dialogs under LaunchAgent/SSH shells.
 */
export function buildMobileSubprocessEnv(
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

/**
 * Executes a local mobile CLI helper (`xcrun`, `idb`, fallback `adb`) safely with `shell: false`,
 * sanitized environment, bounded output, and cross-platform `killProcessTree` on timeout/abort.
 */
export async function runSafeMobileSubprocess(
  command: string,
  args: readonly string[],
  opts: { timeoutMs?: number; signal?: AbortSignal; maxBytes?: number; input?: string | Buffer } = {},
): Promise<SafeSubprocessResult> {
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
  const maxBytes = opts.maxBytes ?? MAX_CLI_OUTPUT_BYTES;
  if (opts.signal?.aborted) {
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `Mobile subprocess "${command}" aborted`);
  }

  return new Promise<SafeSubprocessResult>((resolveRun, rejectRun) => {
    const hasInput = opts.input !== undefined;
    const child = spawn(command, [...args], {
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
      env: buildMobileSubprocessEnv(process.env),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const failWithKill = async (reason: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      await terminateChildProcessSafely(child, { killTree: killProcessTree });
      rejectRun(new MobileCuaError("DRIVER_UNAVAILABLE", reason));
    };

    const onAbort = () => {
      void failWithKill(`Mobile subprocess "${command}" aborted`);
    };

    const timer = setTimeout(() => {
      void failWithKill(`Mobile subprocess "${command}" timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (hasInput && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin
      });
      child.stdin.end(opts.input);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.byteLength <= maxBytes) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes + chunk.byteLength <= 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.byteLength;
      }
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(
        new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Failed to spawn mobile tool "${command}": ${err.message}`,
        ),
      );
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
      });
    });
  });
}

export interface IosCliToolAvailability {
  simctlAvailable: boolean;
  devicectlAvailable: boolean;
  idbAvailable: boolean;
}

export interface IosSimctlScreenshotOptions {
  format?: "jpeg" | "png";
  quality?: number;
  maxWidth?: number;
  inlineImage?: boolean;
  maxInlineBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface IosSimctlScreenshotResult {
  data: Buffer;
  mimeType: "image/png" | "image/jpeg";
  /** Pre-resize physical pixel dimensions reported by `simctl` (for logical screenSize derivation). */
  rawImageSizePx?: MobileCuaImageSize;
}

export type IosIdbButton = "HOME" | "LOCK" | "SIDE_BUTTON" | "SIRI" | "APPLE_PAY";

/** USB HID Keyboard/Keypad Usage Page (0x07) keycodes accepted by `idb ui key`. */
export const IOS_IDB_HID_KEYCODES: Readonly<Record<string, number>> = Object.freeze({
  enter: 40,
  return: 40,
  escape: 41,
  esc: 41,
  backspace: 42,
  delete: 42,
  tab: 43,
  space: 44,
  forward_delete: 76,
  right: 79,
  left: 80,
  down: 81,
  up: 82,
});

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile action aborted"));
  }
  return new Promise<void>((resolveDelay, rejectDelay) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile action aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface IosInstalledAppInfo {
  bundleId: string;
  name?: string;
  version?: string;
  bundleVersion?: string;
  appClip?: boolean;
  hidden?: boolean;
  removable?: boolean;
}

const IOS_HID_LEFT_GUI_KEYCODE = 227;
const IOS_HID_V_KEYCODE = 25;
const DEFAULT_IDB_DOUBLE_TAP_STAGGER_MS = 80;

/**
 * macOS `xcrun simctl` / `xcrun devicectl` / optional `idb` / optional external `axe` adapter
 * for iOS discovery, Wi-Fi keep-alive, loopback forwarders, and zero-install actions.
 * Gracefully reports unavailable on Linux and Windows.
 */
export class IosCliAdapter {
  private readonly platform: NodeJS.Platform;
  private readonly xcrunBin: string | null;
  private readonly idbBin: string | null;
  private readonly sipsBin: string | null;
  private readonly osascriptBin: string | null;
  private readonly iproxyBin: string | null | undefined;
  private readonly goIosBin: string | null | undefined;
  private readonly axeBin: string | null;
  private readonly findOnPath: (name: string) => string | null;
  private readonly runSubprocess: typeof runSafeMobileSubprocess;
  private readonly keepAlive: IosCoreDeviceKeepAlive;
  private readonly axeClientFactory?: (udid: string) => AxeServeClient | null;
  private readonly axeClients = new Map<string, AxeServeClient>();

  constructor(opts: {
    platform?: NodeJS.Platform;
    xcrunBin?: string | null;
    idbBin?: string | null;
    sipsBin?: string | null;
    osascriptBin?: string | null;
    iproxyBin?: string | null;
    goIosBin?: string | null;
    axeBin?: string | null;
    env?: NodeJS.ProcessEnv;
    findOnPath?: (name: string) => string | null;
    fileExists?: (path: string) => boolean;
    keepAlive?: IosCoreDeviceKeepAlive;
    axeClientFactory?: (udid: string) => AxeServeClient | null;
    runSubprocess?: typeof runSafeMobileSubprocess;
  } = {}) {
    this.platform = opts.platform ?? process.platform;
    this.findOnPath = opts.findOnPath ?? findExecutableOnPath;
    this.xcrunBin =
      opts.xcrunBin !== undefined
        ? opts.xcrunBin
        : this.platform === "darwin"
          ? this.findOnPath("xcrun")
          : null;
    this.idbBin =
      opts.idbBin !== undefined
        ? opts.idbBin
        : this.platform === "darwin"
          ? this.findOnPath("idb")
          : null;
    this.sipsBin =
      opts.sipsBin !== undefined
        ? opts.sipsBin
        : this.platform === "darwin"
          ? this.findOnPath("sips")
          : null;
    this.osascriptBin =
      opts.osascriptBin !== undefined
        ? opts.osascriptBin
        : this.platform === "darwin"
          ? this.findOnPath("osascript")
          : null;
    this.iproxyBin = opts.iproxyBin;
    this.goIosBin = opts.goIosBin;
    this.axeBin = resolveExternalAxeBinary({
      axeBin: opts.axeBin,
      env: opts.env,
      findOnPath: this.findOnPath,
      fileExists: opts.fileExists,
    });
    this.runSubprocess = opts.runSubprocess ?? runSafeMobileSubprocess;
    this.keepAlive =
      opts.keepAlive ??
      new IosCoreDeviceKeepAlive({
        platform: this.platform,
        xcrunBin: this.xcrunBin,
      });
    this.axeClientFactory = opts.axeClientFactory;
  }

  public hasIdb(): boolean {
    return Boolean(this.idbBin);
  }

  public hasAxe(): boolean {
    return Boolean(this.axeBin || this.axeClientFactory);
  }

  private getAxeClient(udid: string): AxeServeClient | null {
    if (!this.hasAxe()) return null;
    const key = udid.trim().toLowerCase();
    const existing = this.axeClients.get(key);
    if (existing) return existing;
    const created = this.axeClientFactory
      ? this.axeClientFactory(udid)
      : this.axeBin
        ? new AxeServeClient({
            udid,
            axeBin: this.axeBin,
            platform: this.platform,
          })
        : null;
    if (created) {
      this.axeClients.set(key, created);
    }
    return created;
  }

  public ensureWifiKeepAlive(udid: string, opts?: { signal?: AbortSignal }): boolean {
    return this.keepAlive.touch(udid, opts);
  }

  public async stopWifiKeepAlive(udid: string): Promise<void> {
    await this.keepAlive.stop(udid);
  }

  public detectLoopbackForwarder(opts?: {
    transport?: "usb" | "wireless";
  }): DetectedIosLoopbackForwarder {
    return detectIosLoopbackForwarder({
      transport: opts?.transport,
      platform: this.platform,
      iproxyBin: this.iproxyBin,
      goIosBin: this.goIosBin,
      xcrunBin: this.xcrunBin,
      findOnPath: this.findOnPath,
    });
  }

  public startLoopbackForward(opts: {
    udid: string;
    localPort: number;
    devicePort: number;
    transport?: "usb" | "wireless";
    signal?: AbortSignal;
  }): IosLoopbackForwardHandle {
    return startIosLoopbackForwarder({
      ...opts,
      platform: this.platform,
      iproxyBin: this.iproxyBin,
      goIosBin: this.goIosBin,
      findOnPath: this.findOnPath,
    });
  }

  public async dispose(): Promise<void> {
    const clients = [...this.axeClients.values()];
    this.axeClients.clear();
    await Promise.all([
      this.keepAlive.dispose(),
      ...clients.map((c) => c.close().catch(() => undefined)),
    ]);
  }

  public async probeAvailability(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<IosCliToolAvailability> {
    if (this.platform !== "darwin") {
      return { simctlAvailable: false, devicectlAvailable: false, idbAvailable: false };
    }
    const timeoutMs = opts?.timeoutMs ?? 3_000;
    let simctlAvailable = false;
    let devicectlAvailable = false;
    if (this.xcrunBin) {
      const [simRes, devRes] = await Promise.allSettled([
        this.runSubprocess(this.xcrunBin, ["simctl", "help"], {
          timeoutMs,
          signal: opts?.signal,
        }),
        this.runSubprocess(this.xcrunBin, ["devicectl", "--version"], {
          timeoutMs,
          signal: opts?.signal,
        }),
      ]);
      simctlAvailable = simRes.status === "fulfilled" && simRes.value.exitCode === 0;
      devicectlAvailable = devRes.status === "fulfilled" && devRes.value.exitCode === 0;
    }
    return {
      simctlAvailable,
      devicectlAvailable,
      idbAvailable: Boolean(this.idbBin),
    };
  }

  public async listSimulators(opts?: {
    includeOffline?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    if (this.platform !== "darwin" || !this.xcrunBin) return [];
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "list", "devices", "-j"],
      { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) return [];
    let parsed: { devices?: Record<string, Array<Record<string, unknown>>> };
    try {
      parsed = JSON.parse(res.stdout) as { devices?: Record<string, Array<Record<string, unknown>>> };
    } catch {
      return [];
    }
    const out: MobileCuaDeviceInfo[] = [];
    for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      const osMatch = /iOS[-.](\d+)[-.](\d+)/i.exec(runtimeKey);
      const osVersion = osMatch ? `${osMatch[1]}.${osMatch[2]}` : undefined;
      for (const item of list) {
        const udid = typeof item.udid === "string" ? item.udid.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : udid;
        const rawState = typeof item.state === "string" ? item.state.toLowerCase() : "unknown";
        const isBooted = rawState === "booted";
        if (!isBooted && !opts?.includeOffline) continue;
        if (!udid) continue;
        out.push({
          deviceId: udid,
          name,
          platform: "ios",
          kind: "simulator",
          transport: "simulator",
          state: isBooted ? "booted" : "offline",
          ...(osVersion ? { osVersion } : {}),
          driver: "ios_simctl",
        });
      }
    }
    return out;
  }

  public async listDevicectlDevices(opts?: {
    includeOffline?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    if (this.platform !== "darwin" || !this.xcrunBin) return [];
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-devicectl-")));
    const jsonPath = join(workDir, "devices.json");
    try {
      const res = await this.runSubprocess(
        this.xcrunBin,
        ["devicectl", "list", "devices", "--json-output", jsonPath],
        { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
      );
      if (res.exitCode !== 0) return [];
      const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        result?: { devices?: Array<Record<string, unknown>> };
      };
      const out: MobileCuaDeviceInfo[] = [];
      for (const dev of raw.result?.devices ?? []) {
        const hw = (dev.hardwareProperties as Record<string, unknown> | undefined) ?? {};
        const dp = (dev.deviceProperties as Record<string, unknown> | undefined) ?? {};
        const cp = (dev.connectionProperties as Record<string, unknown> | undefined) ?? {};
        // Xcode 26/27 `devicectl list devices` returns both physical devices
        // (`hardwareProperties.reality === "physical"`) and simulators (`"simulated"`).
        // Simulators are owned exclusively by `listSimulators` (`kind: "simulator"`, `driver: "ios_simctl"`).
        const reality = String(hw.reality ?? dev.reality ?? "").trim().toLowerCase();
        if (reality === "simulated") continue;
        // Skip non-iOS/iPadOS entries (e.g. macOS, watchOS, tvOS, visionOS) when platform is reported.
        const rawPlatform = String(hw.platform ?? dp.platform ?? "").trim().toLowerCase();
        if (rawPlatform && rawPlatform !== "ios" && rawPlatform !== "ipados") continue;
        const udid =
          (typeof hw.udid === "string" && hw.udid.trim()) ||
          (typeof dev.identifier === "string" && dev.identifier.trim()) ||
          "";
        if (!udid) continue;
        const tunnelState =
          typeof cp.tunnelState === "string" ? cp.tunnelState.trim().toLowerCase() : "";
        const pairingState =
          typeof cp.pairingState === "string" ? cp.pairingState.trim().toLowerCase() : "";
        const transportType =
          typeof cp.transportType === "string" ? cp.transportType.trim().toLowerCase() : "";
        const isOnline =
          tunnelState === "connected" ||
          (!tunnelState &&
            pairingState === "paired" &&
            (transportType === "wired" || transportType === "usb" || transportType === "localnetwork"));
        const state: MobileCuaDeviceInfo["state"] = isOnline
          ? "online"
          : pairingState === "unpaired"
            ? "unauthorized"
            : "offline";
        if (!isOnline && !opts?.includeOffline) continue;
        const deviceTransport: MobileCuaDeviceTransport =
          transportType === "localnetwork" || transportType === "wifi" || transportType === "wireless"
            ? "wireless"
            : transportType === "wired" || transportType === "usb"
              ? "usb"
              : "usb";
        out.push({
          deviceId: udid,
          name: typeof dp.name === "string" && dp.name.trim() ? dp.name.trim() : udid,
          platform: "ios",
          kind: "real",
          transport: deviceTransport,
          state,
          ...(typeof dp.osVersionNumber === "string" ? { osVersion: dp.osVersionNumber } : {}),
          ...(typeof hw.marketingName === "string" ? { model: hw.marketingName } : {}),
          driver: "ios_devicectl",
        });
      }
      return out;
    } catch {
      return [];
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async runSipsTransform(
    inputPath: string,
    outputPath: string,
    opts: {
      format?: "jpeg" | "png";
      quality?: number;
      resampleWidth?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<Buffer | null> {
    if (!this.sipsBin) return null;
    const args: string[] = [];
    if (opts.format) {
      args.push("-s", "format", opts.format);
    }
    if (
      opts.format === "jpeg" &&
      typeof opts.quality === "number" &&
      Number.isFinite(opts.quality)
    ) {
      const clampedQuality = Math.max(30, Math.min(95, Math.round(opts.quality)));
      args.push("-s", "formatOptions", String(clampedQuality));
    }
    if (
      typeof opts.resampleWidth === "number" &&
      Number.isFinite(opts.resampleWidth) &&
      opts.resampleWidth > 0
    ) {
      args.push("--resampleWidth", String(Math.round(opts.resampleWidth)));
    }
    if (args.length === 0) return null;
    args.push(inputPath, "--out", outputPath);
    const res = await this.runSubprocess(this.sipsBin, args, {
      timeoutMs: opts.timeoutMs ?? 10_000,
      signal: opts.signal,
    });
    if (res.exitCode !== 0 || !existsSync(outputPath)) {
      return null;
    }
    return readFileSync(outputPath);
  }

  public async simctlScreenshot(
    udid: string,
    opts: IosSimctlScreenshotOptions = {},
  ): Promise<IosSimctlScreenshotResult> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const requestedFormat = opts.format ?? "png";
    const allowInlineFallback = opts.inlineImage !== false;
    const maxInlineBytes = Math.max(64 * 1024, opts.maxInlineBytes ?? MOBILE_CUA_INLINE_IMAGE_MAX_BYTES);
    const requestedMaxWidth =
      typeof opts.maxWidth === "number" && Number.isFinite(opts.maxWidth) && opts.maxWidth > 0
        ? Math.round(opts.maxWidth)
        : undefined;
    const requestedQuality =
      typeof opts.quality === "number" && Number.isFinite(opts.quality)
        ? Math.max(30, Math.min(95, Math.round(opts.quality)))
        : undefined;

    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-simctl-shot-")));
    const rawExt = requestedFormat === "jpeg" ? "jpg" : "png";
    const rawPath = join(workDir, `screen-raw.${rawExt}`);
    try {
      const captureRes = await this.runSubprocess(
        this.xcrunBin,
        ["simctl", "io", udid, "screenshot", `--type=${requestedFormat}`, rawPath],
        { timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal },
      );
      if (captureRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `simctl screenshot failed: ${captureRes.stderr.trim() || `exit ${captureRes.exitCode}`}`,
        );
      }

      const rawData = readFileSync(rawPath);
      const rawMime: "image/png" | "image/jpeg" =
        requestedFormat === "jpeg" ? "image/jpeg" : "image/png";
      const rawImageSizePx = inspectMobileImageDimensions(rawData, rawMime);

      let currentData: Buffer = rawData;
      let currentMime: "image/png" | "image/jpeg" = rawMime;

      const needsResize =
        requestedMaxWidth !== undefined &&
        (rawImageSizePx ? rawImageSizePx.width > requestedMaxWidth : true);

      if (requestedFormat === "jpeg") {
        if (this.sipsBin && (needsResize || requestedQuality !== undefined)) {
          const outPath = join(workDir, "screen-out.jpg");
          const transformed = await this.runSipsTransform(rawPath, outPath, {
            format: "jpeg",
            quality: requestedQuality ?? 80,
            ...(needsResize ? { resampleWidth: requestedMaxWidth } : {}),
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
          });
          if (transformed && transformed.byteLength > 0) {
            currentData = transformed;
            currentMime = "image/jpeg";
          }
        }
      } else if (this.sipsBin && needsResize) {
        const outPath = join(workDir, "screen-resized.png");
        const resizedPng = await this.runSipsTransform(rawPath, outPath, {
          resampleWidth: requestedMaxWidth,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        });
        if (resizedPng && resizedPng.byteLength > 0) {
          currentData = resizedPng;
          currentMime = "image/png";
        }
      }

      // If inline image is enabled and output exceeds the 512 KiB MCP inline budget,
      // progressively compact to a readable resized JPEG so MCP callers receive the inline image block.
      if (allowInlineFallback && currentData.byteLength > maxInlineBytes) {
        if (this.sipsBin) {
          const rawWidth = rawImageSizePx?.width;
          const capWidth = (target: number): number | undefined => {
            const bounded =
              requestedMaxWidth !== undefined ? Math.min(requestedMaxWidth, target) : target;
            if (rawWidth !== undefined) {
              return rawWidth > bounded ? bounded : undefined;
            }
            return bounded;
          };
          const attempts: Array<{ maxW: number; quality: number }> = [
            { maxW: requestedMaxWidth ?? 900, quality: requestedQuality ?? 78 },
            { maxW: 720, quality: Math.min(requestedQuality ?? 70, 68) },
            { maxW: 540, quality: 55 },
          ];
          let bestData: Buffer = currentData;
          let bestMime: "image/png" | "image/jpeg" = currentMime;
          for (let i = 0; i < attempts.length; i += 1) {
            const attempt = attempts[i]!;
            const outPath = join(workDir, `screen-compact-${i}.jpg`);
            const compacted = await this.runSipsTransform(rawPath, outPath, {
              format: "jpeg",
              quality: attempt.quality,
              resampleWidth: capWidth(attempt.maxW),
              timeoutMs: opts.timeoutMs,
              signal: opts.signal,
            });
            if (compacted && compacted.byteLength > 0) {
              if (
                bestMime !== "image/jpeg" ||
                compacted.byteLength < bestData.byteLength
              ) {
                bestData = compacted;
                bestMime = "image/jpeg";
              }
              if (compacted.byteLength <= maxInlineBytes) {
                break;
              }
            }
          }
          currentData = bestData;
          currentMime = bestMime;
        } else if (currentMime === "image/png") {
          const fallbackJpgPath = join(workDir, "screen-fallback.jpg");
          const jpgRes = await this.runSubprocess(
            this.xcrunBin,
            ["simctl", "io", udid, "screenshot", "--type=jpeg", fallbackJpgPath],
            { timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal },
          );
          if (jpgRes.exitCode === 0 && existsSync(fallbackJpgPath)) {
            const jpgBuf = readFileSync(fallbackJpgPath);
            if (jpgBuf.byteLength > 0 && jpgBuf.byteLength < currentData.byteLength) {
              currentData = jpgBuf;
              currentMime = "image/jpeg";
            }
          }
        }
      }

      return {
        data: currentData,
        mimeType: currentMime,
        ...(rawImageSizePx ? { rawImageSizePx } : {}),
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  public async simctlScreenshotPng(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Buffer> {
    const res = await this.simctlScreenshot(udid, {
      format: "png",
      inlineImage: false,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
    return res.data;
  }

  public async simctlLaunchApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "launch", udid, bundleId],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl launch failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async simctlTerminateApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "terminate", udid, bundleId],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl terminate failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async simctlOpenUrl(
    udid: string,
    url: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const safeUrl = assertSafeMobileOpenUrl(url);
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "openurl", udid, safeUrl],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl openurl failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  /**
   * Launches an app on a physical iOS device via native `xcrun devicectl device process launch`
   * without requiring a loopback WDA server.
   */
  public async devicectlLaunchApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun devicectl is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["devicectl", "device", "process", "launch", "--device", udid, bundleId],
      { timeoutMs: opts?.timeoutMs ?? 15_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `devicectl process launch failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  /**
   * Terminates a running app on a physical iOS device via `xcrun devicectl device info processes`
   * + `xcrun devicectl device process terminate --device <udid> --pid <pid>`.
   */
  public async devicectlTerminateApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun devicectl is unavailable on this host");
    }
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-devicectl-proc-")));
    const jsonPath = join(workDir, "processes.json");
    try {
      const listRes = await this.runSubprocess(
        this.xcrunBin,
        ["devicectl", "device", "info", "processes", "--device", udid, "--json-output", jsonPath],
        { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
      );
      if (listRes.exitCode !== 0 || !existsSync(jsonPath)) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `devicectl info processes failed: ${listRes.stderr.trim() || listRes.stdout.trim() || `exit ${listRes.exitCode}`}`,
        );
      }
      const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        result?: { runningProcesses?: Array<Record<string, unknown>> };
      };
      const normBundle = bundleId.trim().toLowerCase();
      const matchingPids: number[] = [];
      for (const proc of parsed.result?.runningProcesses ?? []) {
        const pid = Number(proc.processIdentifier);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const procBundle =
          typeof proc.bundleIdentifier === "string"
            ? proc.bundleIdentifier.trim().toLowerCase()
            : "";
        const execStr =
          typeof proc.executable === "string" ? proc.executable.trim().toLowerCase() : "";
        if (procBundle === normBundle || (normBundle && execStr.includes(`/${normBundle}.app/`))) {
          matchingPids.push(pid);
        }
      }
      for (const pid of matchingPids) {
        const termRes = await this.runSubprocess(
          this.xcrunBin,
          ["devicectl", "device", "process", "terminate", "--device", udid, "--pid", String(pid)],
          { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
        );
        if (termRes.exitCode !== 0) {
          throw new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `devicectl process terminate failed (pid=${pid}): ${termRes.stderr.trim() || termRes.stdout.trim() || `exit ${termRes.exitCode}`}`,
          );
        }
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Lists installed apps on a physical iOS device via `xcrun devicectl device info apps`.
   */
  public async devicectlListApps(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<IosInstalledAppInfo[]> {
    if (this.platform !== "darwin" || !this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun devicectl is unavailable on this host");
    }
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-devicectl-apps-")));
    const jsonPath = join(workDir, "apps.json");
    try {
      const res = await this.runSubprocess(
        this.xcrunBin,
        ["devicectl", "device", "info", "apps", "--device", udid, "--json-output", jsonPath],
        { timeoutMs: opts?.timeoutMs ?? 12_000, signal: opts?.signal },
      );
      if (res.exitCode !== 0 || !existsSync(jsonPath)) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `devicectl info apps failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
        );
      }
      const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        result?: { apps?: Array<Record<string, unknown>> };
      };
      const apps: IosInstalledAppInfo[] = [];
      for (const item of parsed.result?.apps ?? []) {
        const bundleId =
          typeof item.bundleIdentifier === "string" ? item.bundleIdentifier.trim() : "";
        if (!bundleId) continue;
        apps.push({
          bundleId,
          ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
          ...(typeof item.version === "string" && item.version.trim()
            ? { version: item.version.trim() }
            : {}),
          ...(typeof item.bundleVersion === "string" && item.bundleVersion.trim()
            ? { bundleVersion: item.bundleVersion.trim() }
            : {}),
          ...(typeof item.appClip === "boolean" ? { appClip: item.appClip } : {}),
          ...(typeof item.hidden === "boolean" ? { hidden: item.hidden } : {}),
          ...(typeof item.removable === "boolean" ? { removable: item.removable } : {}),
        });
      }
      return apps;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Copies UTF-8 text into an iOS Simulator's pasteboard via `xcrun simctl pbcopy <udid>`.
   */
  public async simctlPbcopy(
    udid: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const res = await this.runSubprocess(this.xcrunBin, ["simctl", "pbcopy", udid], {
      timeoutMs: opts?.timeoutMs ?? 8_000,
      signal: opts?.signal,
      input: text,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl pbcopy failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbDescribeAll(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        return await axe.describeAll(opts);
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        // Transparent fallback to idb below
      }
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "describe-all", "--udid", udid, "--json"],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb describe-all failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
    return JSON.parse(res.stdout);
  }

  public async idbTap(
    udid: string,
    x: number,
    y: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.tap(x, y, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const args: string[] = ["ui", "tap", "--udid", udid];
    if (
      typeof opts?.durationSec === "number" &&
      Number.isFinite(opts.durationSec) &&
      opts.durationSec > 0
    ) {
      args.push("--duration", String(Number(opts.durationSec.toFixed(3))));
    }
    args.push(String(rx), String(ry));
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb tap failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbDoubleTap(
    udid: string,
    x: number,
    y: number,
    opts?: { delayMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.doubleTap(x, y, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (opts?.delayMs !== undefined) {
      await this.idbTap(udid, x, y, opts);
      await abortableDelay(Math.max(0, opts.delayMs), opts.signal);
      await this.idbTap(udid, x, y, opts);
      return;
    }
    // Tighten default double-tap: overlap the second cold idb invocation after a short stagger
    // so both touches arrive within iOS's ~300ms double-tap window while staying deterministic on fast runners.
    const firstTap = this.idbTap(udid, x, y, opts);
    let firstDone = false;
    const trackedFirst = firstTap.finally(() => {
      firstDone = true;
    });
    await Promise.race([
      trackedFirst.catch(() => undefined),
      abortableDelay(DEFAULT_IDB_DOUBLE_TAP_STAGGER_MS, opts?.signal),
    ]);
    if (opts?.signal?.aborted) {
      await trackedFirst.catch(() => undefined);
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile action aborted");
    }
    const secondTap = this.idbTap(udid, x, y, opts);
    if (firstDone) {
      await trackedFirst;
      await secondTap;
    } else {
      await Promise.all([trackedFirst, secondTap]);
    }
  }

  public async idbSwipe(
    udid: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.swipe(x1, y1, x2, y2, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const rx1 = Math.max(0, Math.round(x1));
    const ry1 = Math.max(0, Math.round(y1));
    const rx2 = Math.max(0, Math.round(x2));
    const ry2 = Math.max(0, Math.round(y2));
    const args: string[] = ["ui", "swipe", "--udid", udid];
    if (
      typeof opts?.durationSec === "number" &&
      Number.isFinite(opts.durationSec) &&
      opts.durationSec > 0
    ) {
      args.push("--duration", String(Number(opts.durationSec.toFixed(3))));
    }
    args.push(String(rx1), String(ry1), String(rx2), String(ry2));
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb swipe failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  private async triggerSimulatorPaste(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.keyCombo([IOS_HID_LEFT_GUI_KEYCODE], IOS_HID_V_KEYCODE, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (this.idbBin) {
      const comboRes = await this.runSubprocess(
        this.idbBin,
        [
          "ui",
          "key-combo",
          "--udid",
          udid,
          String(IOS_HID_LEFT_GUI_KEYCODE),
          String(IOS_HID_V_KEYCODE),
        ],
        { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
      ).catch(() => null);
      if (comboRes && comboRes.exitCode === 0) {
        return;
      }
    }
    if (this.platform === "darwin" && this.osascriptBin) {
      const osaRes = await this.runSubprocess(
        this.osascriptBin,
        ["-e", 'tell application "System Events" to keystroke "v" using command down'],
        { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
      );
      if (osaRes.exitCode === 0) {
        return;
      }
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Simulator Cmd+V paste failed: ${osaRes.stderr.trim() || `exit ${osaRes.exitCode}`}`,
      );
    }
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      "Simulator Cmd+V paste fallback unavailable after simctl pbcopy",
    );
  }

  public async idbTypeText(
    udid: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.typeText(text, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    // `idb ui text` drops non-ASCII / CJK / Unicode characters: use `xcrun simctl pbcopy` + Cmd+V paste!
    if (/[^\x00-\x7F]/.test(text) && this.xcrunBin) {
      await this.simctlPbcopy(udid, text, opts);
      await this.triggerSimulatorPaste(udid, opts);
      return;
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const args = text.startsWith("-")
      ? ["ui", "text", "--udid", udid, "--", text]
      : ["ui", "text", "--udid", udid, text];
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb text failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbPressButton(
    udid: string,
    button: IosIdbButton,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.pressButton(button, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "button", "--udid", udid, button],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb button failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbPressKey(
    udid: string,
    keycode: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!Number.isInteger(keycode) || keycode <= 0) {
      throw new MobileCuaError(
        "UNSUPPORTED_ACTION",
        `Invalid HID keycode for idb ui key: ${String(keycode)}`,
      );
    }
    const axe = this.getAxeClient(udid);
    if (axe && axe.isAvailable()) {
      try {
        await axe.pressKey(keycode, opts);
        return;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
      }
    }
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "key", "--udid", udid, String(keycode)],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb key failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }
}
