import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findExecutableOnPath,
  killProcessTree,
  resolveBundledToolBinDirs,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

export const DEFAULT_FFPROBE_TIMEOUT_MS = 8_000;
export const DEFAULT_FFMPEG_KEYFRAME_TIMEOUT_MS = 20_000;
export const MAX_VIDEO_KEYFRAMES = 12;
export const DEFAULT_KEYFRAME_MAX_LONG_EDGE_PX = 1280;
export const DEFAULT_KEYFRAME_JPEG_QSCALE = 4;
export const DEFAULT_KEYFRAME_FALLBACK_JPEG_QSCALE = 7;
export const DEFAULT_KEYFRAME_MIN_GAP_SEC = 0.4;
export const DEFAULT_KEYFRAME_END_MARGIN_SEC = 0.15;
export const DEFAULT_SCENE_CHANGE_THRESHOLD = 0.08;
export const DEFAULT_MAX_SINGLE_KEYFRAME_BYTES = 384 * 1024; // 384 KiB
export const DEFAULT_MAX_TOTAL_KEYFRAME_BYTES = 4 * 1024 * 1024; // 4 MiB

export const VIDEO_KEYFRAME_SCALE_FILTER = `scale='min(${DEFAULT_KEYFRAME_MAX_LONG_EDGE_PX},iw)':'min(${DEFAULT_KEYFRAME_MAX_LONG_EDGE_PX},ih)':force_original_aspect_ratio=decrease`;

const MAX_MEDIA_SUBPROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface VideoMetadata {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  hasAudio: boolean;
  codec: string | null;
}

export type VideoKeyframeSource = "start" | "end" | "scene" | "uniform";

export interface PlannedVideoKeyframe {
  timestampSec: number;
  source: VideoKeyframeSource;
}

export interface ExtractedVideoKeyframe {
  index: number;
  timestampSec: number;
  timestampLabel: string;
  mimeType: "image/jpeg";
  data: Buffer;
  byteSize: number;
  source: VideoKeyframeSource;
}

export type VideoKeyframeFallbackReason =
  | "ffmpeg_unavailable"
  | "extraction_failed"
  | "timeout"
  | "aborted"
  | "no_frames";

export interface ExtractVideoKeyframesResult {
  frames: ExtractedVideoKeyframe[];
  metadata: VideoMetadata | null;
  fallbackReason?: VideoKeyframeFallbackReason;
}

export interface MediaSubprocessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export type MediaSubprocessRunner = (
  bin: string,
  args: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
) => Promise<MediaSubprocessResult>;

export interface ProbeVideoMetadataOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  findBin?: (name: string) => string | null;
  runSubprocess?: MediaSubprocessRunner;
}

export interface ExtractVideoKeyframesOptions {
  metadata?: VideoMetadata | null;
  maxFrames?: number;
  maxLongEdgePx?: number;
  jpegQscale?: number;
  minGapSec?: number;
  endMarginSec?: number;
  sceneThreshold?: number;
  maxSingleFrameBytes?: number;
  maxTotalBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  findBin?: (name: string) => string | null;
  runSubprocess?: MediaSubprocessRunner;
}

function defaultFindMediaBin(name: string): string | null {
  return findExecutableOnPath(name, resolveBundledToolBinDirs({ onlyExisting: true }));
}

/**
 * Formats seconds as a crisp human-readable timestamp (`MM:SS.d` or `HH:MM:SS.d`).
 */
export function formatVideoTimestamp(seconds: number): string {
  const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenthsTotal = Math.round(clamped * 10);
  const tenths = tenthsTotal % 10;
  const totalWholeSeconds = Math.floor(tenthsTotal / 10);
  const secs = totalWholeSeconds % 60;
  const totalMins = Math.floor(totalWholeSeconds / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);

  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) {
    const hh = String(hours).padStart(2, "0");
    return `${hh}:${mm}:${ss}.${tenths}`;
  }
  return `${mm}:${ss}.${tenths}`;
}

/**
 * Adaptive single-video keyframe budget tuned for UI/screen-recording bug reports.
 * Always capped at `MAX_VIDEO_KEYFRAMES` (12).
 */
export function computeVideoKeyframeBudget(
  durationSec: number | null | undefined,
  hardCap: number = MAX_VIDEO_KEYFRAMES,
): number {
  const cap = Math.max(1, Math.min(Math.trunc(hardCap), MAX_VIDEO_KEYFRAMES));
  if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec < 0) {
    return Math.min(6, cap);
  }
  if (durationSec <= 0.25) return 1;
  if (durationSec <= 10) return Math.min(6, cap);
  if (durationSec <= 30) return Math.min(8, cap);
  if (durationSec <= 90) return Math.min(10, cap);
  return Math.min(12, cap);
}

/**
 * Allocates per-video keyframe budgets when multiple video attachments exist in a single turn
 * so total inline frames remain strictly <= `maxTotalFrames` (hard-capped at 12).
 */
export function allocateVideoKeyframeBudgets(
  durations: ReadonlyArray<number | null | undefined>,
  maxTotalFrames: number = MAX_VIDEO_KEYFRAMES,
): number[] {
  if (durations.length === 0) return [];
  const totalCap = Math.max(1, Math.min(Math.trunc(maxTotalFrames), MAX_VIDEO_KEYFRAMES));
  const desired = durations.map((d) => computeVideoKeyframeBudget(d, totalCap));
  const desiredSum = desired.reduce((a, b) => a + b, 0);
  if (desiredSum <= totalCap) {
    return desired;
  }

  // When totalCap allows at least 2 frames per video, preserve first+last frame guarantee for each.
  const minPerVideo = totalCap >= durations.length * 2 ? 2 : totalCap >= durations.length ? 1 : 0;
  const allocated = desired.map((d) => Math.min(d, minPerVideo));
  let remaining = totalCap - allocated.reduce((a, b) => a + b, 0);

  // If more videos than totalCap, grant 1 frame each to the earliest videos up to totalCap.
  if (minPerVideo === 0) {
    for (let i = 0; i < allocated.length && remaining > 0; i++) {
      allocated[i] = 1;
      remaining -= 1;
    }
    return allocated;
  }

  // Distribute remaining slots proportionally to remaining demand (round-robin largest deficit).
  while (remaining > 0) {
    let bestIdx = -1;
    let bestRatio = -1;
    for (let i = 0; i < desired.length; i++) {
      const deficit = desired[i]! - allocated[i]!;
      if (deficit <= 0) continue;
      const ratio = deficit / desired[i]!;
      if (ratio > bestRatio) {
        bestRatio = ratio;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    allocated[bestIdx]! += 1;
    remaining -= 1;
  }

  return allocated;
}

/**
 * Pure deterministic timestamp selector combining:
 * 1. First & last frame guarantee (`0` and `max(0, duration - endMarginSec)`),
 * 2. Scene-change timestamps (deduped by `minGapSec` and evenly spread if abundant),
 * 3. Uniform largest-gap subdivision fallback for static pauses.
 * Always sorted chronologically ascending and capped at `<= min(maxFrames, 12)`.
 */
export function selectKeyframeTimestamps(opts: {
  durationSec: number;
  maxFrames: number;
  sceneTimestampsSec?: readonly number[];
  minGapSec?: number;
  endMarginSec?: number;
}): PlannedVideoKeyframe[] {
  const durationSec = Number.isFinite(opts.durationSec) && opts.durationSec > 0 ? opts.durationSec : 0;
  const budget = Math.max(1, Math.min(Math.trunc(opts.maxFrames), MAX_VIDEO_KEYFRAMES));
  const minGapSec =
    typeof opts.minGapSec === "number" && Number.isFinite(opts.minGapSec) && opts.minGapSec >= 0
      ? opts.minGapSec
      : DEFAULT_KEYFRAME_MIN_GAP_SEC;
  const endMarginSec =
    typeof opts.endMarginSec === "number" && Number.isFinite(opts.endMarginSec) && opts.endMarginSec >= 0
      ? opts.endMarginSec
      : DEFAULT_KEYFRAME_END_MARGIN_SEC;

  const roundTs = (t: number) => Math.max(0, Math.round(t * 1000) / 1000);
  const startTs = 0;
  const endTs = roundTs(Math.max(0, durationSec - endMarginSec));

  const selected: PlannedVideoKeyframe[] = [{ timestampSec: startTs, source: "start" }];
  if (budget >= 2 && endTs >= 0.25) {
    selected.push({ timestampSec: endTs, source: "end" });
  }
  if (selected.length >= budget || endTs < minGapSec * 1.5) {
    return selected.sort((a, b) => a.timestampSec - b.timestampSec);
  }

  const isTooClose = (candidate: number, list: readonly PlannedVideoKeyframe[]): boolean =>
    list.some((item) => Math.abs(item.timestampSec - candidate) < minGapSec);

  // Step 1: Deduplicate scene-change candidates strictly inside (startTs, endTs)
  const rawScenes = [...(opts.sceneTimestampsSec ?? [])]
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > startTs && t < endTs)
    .map(roundTs)
    .sort((a, b) => a - b);

  const dedupedScenes: number[] = [];
  for (const ts of rawScenes) {
    if (isTooClose(ts, selected)) continue;
    const prev = dedupedScenes[dedupedScenes.length - 1];
    if (prev !== undefined && ts - prev < minGapSec) continue;
    dedupedScenes.push(ts);
  }

  const remainingForScenes = budget - selected.length;
  if (dedupedScenes.length <= remainingForScenes) {
    for (const ts of dedupedScenes) {
      selected.push({ timestampSec: ts, source: "scene" });
    }
  } else if (remainingForScenes > 0) {
    // Evenly pick representatives across detected scene transitions so early bursts don't starve later events
    for (let i = 0; i < remainingForScenes; i++) {
      const idx = Math.floor(((i + 0.5) * dedupedScenes.length) / remainingForScenes);
      const ts = dedupedScenes[Math.min(dedupedScenes.length - 1, idx)]!;
      if (!isTooClose(ts, selected)) {
        selected.push({ timestampSec: ts, source: "scene" });
      }
    }
  }

  // Step 2: Uniform largest-gap subdivision fallback until budget is reached (or no >= minGapSec gap remains)
  selected.sort((a, b) => a.timestampSec - b.timestampSec);
  while (selected.length < budget) {
    let bestMid: number | null = null;
    let bestGap = 0;

    for (let i = 0; i < selected.length - 1; i++) {
      const left = selected[i]!.timestampSec;
      const right = selected[i + 1]!.timestampSec;
      const gap = right - left;
      if (gap >= minGapSec * 2 && gap > bestGap) {
        bestGap = gap;
        bestMid = roundTs((left + right) / 2);
      }
    }

    if (bestMid === null || isTooClose(bestMid, selected)) {
      break;
    }
    selected.push({ timestampSec: bestMid, source: "uniform" });
    selected.sort((a, b) => a.timestampSec - b.timestampSec);
  }

  return selected.slice(0, budget);
}

/**
 * Runs a media binary (`ffprobe` / `ffmpeg`) with sanitized env, `shell: false`,
 * bounded timeout, `AbortSignal` propagation, `killProcessTree` teardown, and
 * guaranteed wait for child `"close"` before returning (Windows EBUSY safe).
 */
export async function runSafeMediaSubprocess(
  bin: string,
  args: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<MediaSubprocessResult> {
  if (opts.signal?.aborted) {
    return { code: null, stdout: "", stderr: "Aborted", timedOut: false, aborted: true };
  }

  const unwrapped = unwrapWindowsCommandShim(bin);
  const fullArgs = [...unwrapped.argsPrefix, ...args];

  return await new Promise<MediaSubprocessResult>((resolvePromise) => {
    const child = spawn(unwrapped.command, fullArgs, {
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeSubprocessEnv(process.env, unwrapped.extraEnv),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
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
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_MEDIA_SUBPROCESS_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_MEDIA_SUBPROCESS_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, stdout, stderr, timedOut, aborted });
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

function parseFrameRateFraction(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  let val: number;
  if (slashIdx > 0) {
    const num = Number(trimmed.slice(0, slashIdx));
    const den = Number(trimmed.slice(slashIdx + 1));
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
    val = num / den;
  } else {
    val = Number(trimmed);
  }
  if (!Number.isFinite(val) || val <= 0 || val > 240) return null;
  return Math.round(val * 100) / 100;
}

function parsePositiveNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function parsePositiveInt(raw: unknown): number | null {
  const n = parsePositiveNumber(raw);
  if (n === null || n <= 0) return null;
  return Math.trunc(n);
}

function extractStreamRotationDegrees(videoStream: Record<string, unknown>): number {
  const tags = videoStream.tags as Record<string, unknown> | undefined;
  if (tags && tags.rotate !== undefined) {
    const deg = Number(tags.rotate);
    if (Number.isFinite(deg)) return ((Math.trunc(deg) % 360) + 360) % 360;
  }
  if (Array.isArray(videoStream.side_data_list)) {
    for (const item of videoStream.side_data_list) {
      if (!item || typeof item !== "object") continue;
      const rot = Number((item as Record<string, unknown>).rotation);
      if (Number.isFinite(rot)) return ((Math.trunc(rot) % 360) + 360) % 360;
    }
  }
  return 0;
}

/**
 * Parses `ffprobe -print_format json -show_format -show_streams` stdout into `VideoMetadata`.
 */
export function parseFfprobeJsonOutput(stdout: string): VideoMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as {
    format?: Record<string, unknown>;
    streams?: Array<Record<string, unknown>>;
  };
  const streams = Array.isArray(rec.streams) ? rec.streams : [];
  const videoStream = streams.find((s) => s && s.codec_type === "video");
  const hasAudio = streams.some((s) => s && s.codec_type === "audio");

  const durationRaw =
    parsePositiveNumber(rec.format?.duration) ?? parsePositiveNumber(videoStream?.duration);
  const durationSec = durationRaw !== null ? Math.round(durationRaw * 1000) / 1000 : null;

  let width = parsePositiveInt(videoStream?.width);
  let height = parsePositiveInt(videoStream?.height);
  if (videoStream && width !== null && height !== null) {
    const rot = extractStreamRotationDegrees(videoStream);
    if (rot === 90 || rot === 270) {
      [width, height] = [height, width];
    }
  }

  const fps =
    parseFrameRateFraction(videoStream?.avg_frame_rate) ??
    parseFrameRateFraction(videoStream?.r_frame_rate);
  const codec =
    typeof videoStream?.codec_name === "string" && videoStream.codec_name.trim().length > 0
      ? videoStream.codec_name.trim()
      : null;

  if (durationSec === null && width === null && height === null && codec === null && !hasAudio) {
    return null;
  }

  return {
    durationSec,
    width,
    height,
    fps,
    hasAudio,
    codec,
  };
}

/**
 * Probes a materialized video file via `ffprobe` with bounded timeout (default 8s) and
 * graceful degradation (`null` when `ffprobe` is missing or probing fails).
 */
export async function probeVideoMetadata(
  videoPath: string,
  opts: ProbeVideoMetadataOptions = {},
): Promise<VideoMetadata | null> {
  if (!videoPath || opts.signal?.aborted) return null;
  const findBin = opts.findBin ?? defaultFindMediaBin;
  const ffprobeBin = findBin("ffprobe");
  if (!ffprobeBin) return null;

  const runner = opts.runSubprocess ?? runSafeMediaSubprocess;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_FFPROBE_TIMEOUT_MS;

  try {
    const res = await runner(
      ffprobeBin,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", videoPath],
      { timeoutMs, signal: opts.signal },
    );
    if (res.code !== 0 || res.timedOut || res.aborted || !res.stdout.trim()) {
      return null;
    }
    return parseFfprobeJsonOutput(res.stdout);
  } catch {
    return null;
  }
}

export function parseShowinfoPtsTimes(stderr: string): number[] {
  const times: number[] = [];
  const re = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stderr)) !== null) {
    const val = Number(match[1]);
    if (Number.isFinite(val) && val >= 0) {
      times.push(val);
    }
  }
  return times;
}

export function buildVideoKeyframeScaleFilter(maxLongEdgePx: number = DEFAULT_KEYFRAME_MAX_LONG_EDGE_PX): string {
  const px = Math.max(64, Math.trunc(maxLongEdgePx));
  return `scale='min(${px},iw)':'min(${px},ih)':force_original_aspect_ratio=decrease`;
}

/**
 * Extracts adaptive UI/screen-recording keyframes via `ffmpeg`:
 * - Guarantees first (`t ~ 0`) and last (`max(0, duration - 0.15)`) frames,
 * - Combines scene-change detection + uniform largest-gap fallback with ~0.4s deduplication,
 * - Scales long edge to max 1280px (no upscaling, aspect ratio preserved) as crisp JPEG,
 * - Enforces hard frame count cap (<= 12), per-frame byte cap, total byte cap, and 20s timeout
 *   with `killProcessTree` teardown and clean temp-dir cleanup.
 */
export async function extractVideoKeyframes(
  videoPath: string,
  opts: ExtractVideoKeyframesOptions = {},
): Promise<ExtractVideoKeyframesResult> {
  const findBin = opts.findBin ?? defaultFindMediaBin;
  const runner = opts.runSubprocess ?? runSafeMediaSubprocess;
  const totalTimeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_FFMPEG_KEYFRAME_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  if (opts.signal?.aborted) {
    return { frames: [], metadata: opts.metadata ?? null, fallbackReason: "aborted" };
  }

  const ffmpegBin = findBin("ffmpeg");
  if (!ffmpegBin) {
    return {
      frames: [],
      metadata: opts.metadata ?? null,
      fallbackReason: "ffmpeg_unavailable",
    };
  }

  let metadata: VideoMetadata | null = opts.metadata ?? null;
  if (metadata === undefined || opts.metadata === undefined) {
    const probeBudget = Math.min(DEFAULT_FFPROBE_TIMEOUT_MS, Math.max(1_000, Math.floor(remainingMs() * 0.35)));
    metadata = await probeVideoMetadata(videoPath, {
      timeoutMs: probeBudget,
      signal: opts.signal,
      findBin,
      runSubprocess: runner,
    });
  }

  if (opts.signal?.aborted) {
    return { frames: [], metadata, fallbackReason: "aborted" };
  }
  if (remainingMs() < 250) {
    return { frames: [], metadata, fallbackReason: "timeout" };
  }

  const maxFrames = Math.max(
    1,
    Math.min(
      Math.trunc(opts.maxFrames ?? computeVideoKeyframeBudget(metadata?.durationSec ?? null)),
      MAX_VIDEO_KEYFRAMES,
    ),
  );
  const maxLongEdgePx = opts.maxLongEdgePx ?? DEFAULT_KEYFRAME_MAX_LONG_EDGE_PX;
  const scaleFilter = buildVideoKeyframeScaleFilter(maxLongEdgePx);
  const qscale = Math.max(2, Math.min(31, Math.trunc(opts.jpegQscale ?? DEFAULT_KEYFRAME_JPEG_QSCALE)));
  const minGapSec = opts.minGapSec ?? DEFAULT_KEYFRAME_MIN_GAP_SEC;
  const endMarginSec = opts.endMarginSec ?? DEFAULT_KEYFRAME_END_MARGIN_SEC;
  const sceneThreshold = opts.sceneThreshold ?? DEFAULT_SCENE_CHANGE_THRESHOLD;
  const maxSingleFrameBytes = opts.maxSingleFrameBytes ?? DEFAULT_MAX_SINGLE_KEYFRAME_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_KEYFRAME_BYTES;

  const tempDir = mkdtempSync(join(tmpdir(), "nous-vframes-"));
  let sawTimeout = false;

  try {
    const durationSec = metadata?.durationSec ?? null;

    if (durationSec !== null && durationSec > 0) {
      // Optional fast scene-change detection pass for videos > 1s when budget > 2
      let sceneTimestampsSec: number[] = [];
      if (maxFrames > 2 && durationSec > 1.0 && remainingMs() > 2_000) {
        const sceneTimeout = Math.min(8_000, Math.floor(remainingMs() * 0.4));
        const sceneRes = await runner(
          ffmpegBin,
          [
            "-hide_banner",
            "-loglevel",
            "info",
            "-i",
            videoPath,
            "-vf",
            `fps=2,scale='min(480,iw)':-2,select='gt(scene,${sceneThreshold})',showinfo`,
            "-an",
            "-sn",
            "-dn",
            "-f",
            "null",
            "-",
          ],
          { timeoutMs: sceneTimeout, signal: opts.signal },
        );
        if (sceneRes.aborted) {
          return { frames: [], metadata, fallbackReason: "aborted" };
        }
        if (sceneRes.timedOut) {
          sawTimeout = true;
        } else if (sceneRes.code === 0) {
          sceneTimestampsSec = parseShowinfoPtsTimes(sceneRes.stderr);
        }
      }

      const plan = selectKeyframeTimestamps({
        durationSec,
        maxFrames,
        sceneTimestampsSec,
        minGapSec,
        endMarginSec,
      });

      const extracted: ExtractedVideoKeyframe[] = [];
      let totalBytes = 0;

      const extractSingleFrame = async (
        target: PlannedVideoKeyframe,
        slotIndex: number,
        quality: number,
        mode: "fast_seek" | "sseof" | "accurate_seek",
      ): Promise<Buffer | null> => {
        const rem = remainingMs();
        if (rem < 200) {
          sawTimeout = true;
          return null;
        }
        const outPath = join(tempDir, `frame_${String(slotIndex).padStart(3, "0")}_${mode}_q${quality}.jpg`);
        const seekArgs =
          mode === "sseof"
            ? ["-sseof", `-${Math.max(0.2, endMarginSec + 0.1).toFixed(3)}`, "-i", videoPath]
            : mode === "fast_seek"
              ? ["-ss", target.timestampSec.toFixed(3), "-i", videoPath]
              : ["-i", videoPath, "-ss", target.timestampSec.toFixed(3)];

        const res = await runner(
          ffmpegBin,
          [
            "-hide_banner",
            "-y",
            "-loglevel",
            "error",
            ...seekArgs,
            "-vf",
            scaleFilter,
            "-frames:v",
            "1",
            "-q:v",
            String(quality),
            outPath,
          ],
          { timeoutMs: Math.min(rem, 8_000), signal: opts.signal },
        );
        if (res.aborted) {
          return null;
        }
        if (res.timedOut) {
          sawTimeout = true;
          return null;
        }
        if (res.code === 0 && existsSync(outPath)) {
          const buf = readFileSync(outPath);
          if (buf.byteLength > 0) return buf;
        }
        return null;
      };

      for (let i = 0; i < plan.length; i++) {
        if (opts.signal?.aborted) {
          return { frames: [], metadata, fallbackReason: "aborted" };
        }
        if (remainingMs() < 200) {
          sawTimeout = true;
          break;
        }
        const item = plan[i]!;
        let buf = await extractSingleFrame(item, i, qscale, "fast_seek");
        if (!buf && !opts.signal?.aborted && remainingMs() >= 250) {
          buf = await extractSingleFrame(
            item,
            i,
            qscale,
            item.source === "end" ? "sseof" : "accurate_seek",
          );
        }
        if (!buf) continue;

        if (buf.byteLength > maxSingleFrameBytes && !opts.signal?.aborted && remainingMs() >= 250) {
          const smaller = await extractSingleFrame(
            item,
            i,
            Math.max(qscale + 2, DEFAULT_KEYFRAME_FALLBACK_JPEG_QSCALE),
            item.source === "end" ? "sseof" : "fast_seek",
          );
          if (smaller && smaller.byteLength < buf.byteLength) {
            buf = smaller;
          }
        }
        if (buf.byteLength > maxSingleFrameBytes) continue;
        if (totalBytes + buf.byteLength > maxTotalBytes) {
          // Keep trying if this is the final frame? Respect hard total cap strictly.
          continue;
        }

        totalBytes += buf.byteLength;
        extracted.push({
          index: extracted.length + 1,
          timestampSec: item.timestampSec,
          timestampLabel: formatVideoTimestamp(item.timestampSec),
          mimeType: "image/jpeg",
          data: buf,
          byteSize: buf.byteLength,
          source: item.source,
        });
      }

      if (extracted.length > 0) {
        return { frames: extracted, metadata };
      }
      return {
        frames: [],
        metadata,
        fallbackReason: opts.signal?.aborted
          ? "aborted"
          : sawTimeout
            ? "timeout"
            : "extraction_failed",
      };
    }

    // Fallback path when duration is unknown (e.g. `ffprobe` unavailable or container lacks duration):
    // Single-pass extraction with frame 0 + scene-change filter + showinfo timestamps, capped at `maxFrames`.
    const pattern = join(tempDir, "fallback_%03d.jpg");
    const fallbackRes = await runner(
      ffmpegBin,
      [
        "-hide_banner",
        "-y",
        "-loglevel",
        "info",
        "-i",
        videoPath,
        "-vf",
        `select='eq(n,0)+gt(scene,${sceneThreshold})',${scaleFilter},showinfo`,
        "-vsync",
        "vfr",
        "-frames:v",
        String(maxFrames),
        "-q:v",
        String(qscale),
        pattern,
      ],
      { timeoutMs: remainingMs(), signal: opts.signal },
    );
    if (fallbackRes.aborted) {
      return { frames: [], metadata, fallbackReason: "aborted" };
    }
    if (fallbackRes.timedOut) {
      sawTimeout = true;
    }

    const ptsTimes = parseShowinfoPtsTimes(fallbackRes.stderr);
    const files = readdirSync(tempDir)
      .filter((f) => /^fallback_\d+\.jpg$/i.test(f))
      .sort();

    const extracted: ExtractedVideoKeyframe[] = [];
    let totalBytes = 0;
    for (let i = 0; i < files.length && extracted.length < maxFrames; i++) {
      const buf = readFileSync(join(tempDir, files[i]!));
      if (buf.byteLength === 0 || buf.byteLength > maxSingleFrameBytes) continue;
      if (totalBytes + buf.byteLength > maxTotalBytes) break;
      const ts = ptsTimes[i] ?? 0;
      totalBytes += buf.byteLength;
      extracted.push({
        index: extracted.length + 1,
        timestampSec: ts,
        timestampLabel: formatVideoTimestamp(ts),
        mimeType: "image/jpeg",
        data: buf,
        byteSize: buf.byteLength,
        source: i === 0 ? "start" : "scene",
      });
    }

    if (extracted.length > 0) {
      return { frames: extracted, metadata };
    }
    return {
      frames: [],
      metadata,
      fallbackReason: sawTimeout ? "timeout" : "extraction_failed",
    };
  } catch {
    return {
      frames: [],
      metadata,
      fallbackReason: opts.signal?.aborted ? "aborted" : "extraction_failed",
    };
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}
