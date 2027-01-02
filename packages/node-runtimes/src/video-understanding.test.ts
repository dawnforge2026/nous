import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  allocateVideoKeyframeBudgets,
  buildVideoKeyframeScaleFilter,
  computeVideoKeyframeBudget,
  extractVideoKeyframes,
  findExecutableOnPath,
  formatVideoTimestamp,
  MAX_VIDEO_KEYFRAMES,
  parseFfprobeJsonOutput,
  probeVideoMetadata,
  resolveBundledToolBinDirs,
  runSafeMediaSubprocess,
  selectKeyframeTimestamps,
  type MediaSubprocessRunner,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Video Metadata Probing & Adaptive UI-Bug Keyframe Extraction", () => {
  it("computes adaptive frame budgets and scales multi-video turns within hard cap <= 12", () => {
    expect(computeVideoKeyframeBudget(0.1)).toBe(1);
    expect(computeVideoKeyframeBudget(5)).toBe(6);
    expect(computeVideoKeyframeBudget(10)).toBe(6);
    expect(computeVideoKeyframeBudget(22)).toBe(8);
    expect(computeVideoKeyframeBudget(60)).toBe(10);
    expect(computeVideoKeyframeBudget(180)).toBe(12);
    expect(computeVideoKeyframeBudget(180, 99)).toBe(MAX_VIDEO_KEYFRAMES);

    const twoVideos = allocateVideoKeyframeBudgets([8, 25], 12);
    expect(twoVideos.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(12);
    expect(twoVideos[0]).toBeGreaterThanOrEqual(2);
    expect(twoVideos[1]).toBeGreaterThanOrEqual(2);

    const fourVideos = allocateVideoKeyframeBudgets([120, 120, 120, 120], 12);
    expect(fourVideos.reduce((a, b) => a + b, 0)).toBe(12);
    expect(fourVideos.every((b) => b >= 2)).toBe(true);
  });

  it("guarantees first + last frames, deduplicates close scene changes, fills pauses uniformly, and sorts chronologically", () => {
    const plan = selectKeyframeTimestamps({
      durationSec: 20,
      maxFrames: 8,
      // Includes duplicates < 0.4s apart and an out-of-order list
      sceneTimestampsSec: [6.0, 6.2, 6.35, 2.5, 19.95, 0.1],
      minGapSec: 0.4,
      endMarginSec: 0.15,
    });

    expect(plan.length).toBe(8);
    expect(plan.length).toBeLessThanOrEqual(MAX_VIDEO_KEYFRAMES);
    expect(plan[0]).toEqual({ timestampSec: 0, source: "start" });
    expect(plan[plan.length - 1]).toEqual({ timestampSec: 19.85, source: "end" });

    // Chronological & >= 0.4s apart
    for (let i = 1; i < plan.length; i++) {
      expect(plan[i]!.timestampSec).toBeGreaterThan(plan[i - 1]!.timestampSec);
      expect(plan[i]!.timestampSec - plan[i - 1]!.timestampSec).toBeGreaterThanOrEqual(0.39);
    }

    // Scene changes preserved while 6.2 & 6.35 deduped
    const sceneTs = plan.filter((p) => p.source === "scene").map((p) => p.timestampSec);
    expect(sceneTs).toContain(2.5);
    expect(sceneTs).toContain(6.0);
    expect(sceneTs).not.toContain(6.2);
    expect(sceneTs).not.toContain(6.35);

    // Remaining slots filled uniformly across pauses
    expect(plan.some((p) => p.source === "uniform")).toBe(true);
    expect(formatVideoTimestamp(0)).toBe("00:00.0");
    expect(formatVideoTimestamp(3.24)).toBe("00:03.2");
    expect(formatVideoTimestamp(3661.5)).toBe("01:01:01.5");
  });

  it("parses ffprobe JSON metadata (including rotation & fractional fps) and gracefully returns null on missing/failing ffprobe", async () => {
    const parsed = parseFfprobeJsonOutput(
      JSON.stringify({
        format: { duration: "14.250000" },
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 1920,
            height: 1080,
            avg_frame_rate: "30000/1001",
            tags: { rotate: "90" },
          },
          { codec_type: "audio", codec_name: "aac" },
        ],
      }),
    );
    expect(parsed).toEqual({
      durationSec: 14.25,
      width: 1080, // swapped for 90 deg rotation
      height: 1920,
      fps: 29.97,
      hasAudio: true,
      codec: "h264",
    });

    const missingRes = await probeVideoMetadata("/nonexistent/video.mp4", {
      findBin: () => null,
    });
    expect(missingRes).toBeNull();

    const failingRes = await probeVideoMetadata("/nonexistent/video.mp4", {
      findBin: () => "/usr/bin/ffprobe",
      runSubprocess: async () => ({
        code: 1,
        stdout: "",
        stderr: "Invalid data",
        timedOut: false,
        aborted: false,
      }),
    });
    expect(failingRes).toBeNull();
  });

  it("invokes ffmpeg with 1280px max long-edge scale filter, guarantees first+last frames with -sseof fallback, and falls back cleanly on missing/failing ffmpeg", async () => {
    // 1. Missing ffmpeg -> graceful fallback
    const noFfmpeg = await extractVideoKeyframes("/tmp/fake.mp4", {
      metadata: {
        durationSec: 12,
        width: 1920,
        height: 1080,
        fps: 30,
        hasAudio: false,
        codec: "h264",
      },
      findBin: () => null,
    });
    expect(noFfmpeg.frames).toEqual([]);
    expect(noFfmpeg.fallbackReason).toBe("ffmpeg_unavailable");

    // 2. Failing ffmpeg -> graceful fallback
    const failedFfmpeg = await extractVideoKeyframes("/tmp/fake.mp4", {
      metadata: {
        durationSec: 12,
        width: 1920,
        height: 1080,
        fps: 30,
        hasAudio: false,
        codec: "h264",
      },
      findBin: (name) => (name === "ffmpeg" ? "/usr/bin/ffmpeg" : null),
      runSubprocess: async () => ({
        code: 1,
        stdout: "",
        stderr: "decode error",
        timedOut: false,
        aborted: false,
      }),
    });
    expect(failedFfmpeg.frames).toEqual([]);
    expect(failedFfmpeg.fallbackReason).toBe("extraction_failed");

    // 3. Successful mocked ffmpeg: checks scale filter, scene parsing, and -sseof fallback for last frame
    const observedArgs: string[][] = [];
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    let failedFastSeekForEndOnce = false;

    const mockRunner: MediaSubprocessRunner = async (_bin, args) => {
      observedArgs.push([...args]);
      if (args.includes("null")) {
        return {
          code: 0,
          stdout: "",
          stderr: "[Parsed_showinfo_2] n:1 pts_time:3.200000\n[Parsed_showinfo_2] n:2 pts_time:7.400000\n",
          timedOut: false,
          aborted: false,
        };
      }
      const outPath = args[args.length - 1]!;
      // Simulate fast-seek EOF overshoot on the last frame so -sseof fallback is exercised
      const ssIdx = args.indexOf("-ss");
      if (ssIdx >= 0 && args[ssIdx + 1] === "9.850" && !failedFastSeekForEndOnce) {
        failedFastSeekForEndOnce = true;
        return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
      }
      writeFileSync(outPath, fakeJpeg);
      return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
    };

    const ok = await extractVideoKeyframes("/fake/bug.mp4", {
      metadata: {
        durationSec: 10,
        width: 2560,
        height: 1440,
        fps: 60,
        hasAudio: true,
        codec: "h264",
      },
      findBin: (name) => (name === "ffmpeg" ? "/usr/bin/ffmpeg" : null),
      runSubprocess: mockRunner,
    });

    expect(ok.fallbackReason).toBeUndefined();
    expect(ok.frames.length).toBe(6);
    expect(ok.frames[0]?.timestampLabel).toBe("00:00.0");
    expect(ok.frames[0]?.source).toBe("start");
    expect(ok.frames[ok.frames.length - 1]?.timestampLabel).toBe("00:09.9");
    expect(ok.frames[ok.frames.length - 1]?.source).toBe("end");
    expect(ok.frames.some((f) => f.timestampLabel === "00:03.2" && f.source === "scene")).toBe(true);
    expect(observedArgs.some((a) => a.includes("-sseof"))).toBe(true);
    const frameCalls = observedArgs.filter((a) => a.includes("-frames:v"));
    expect(frameCalls.length).toBeGreaterThan(0);
    for (const call of frameCalls) {
      expect(call).toContain(buildVideoKeyframeScaleFilter(1280));
    }
  });

  const realFfmpeg = findExecutableOnPath("ffmpeg", resolveBundledToolBinDirs({ onlyExisting: true }));
  const realFfprobe = findExecutableOnPath("ffprobe", resolveBundledToolBinDirs({ onlyExisting: true }));
  const itWithFfmpeg = realFfmpeg && realFfprobe ? it : it.skip;

  itWithFfmpeg(
    "extracts real 1280px-capped JPEG keyframes and probes metadata from a real synthetic MP4 video",
    async () => {
      const dir = makeTempDir("nous-real-ffmpeg-");
      const videoPath = join(dir, "screen-repro.mp4");

      // Generate a 4-second 1600x900 MP4 with a clear mid-video color transition (scene change)
      const gen = await runSafeMediaSubprocess(
        realFfmpeg!,
        [
          "-hide_banner",
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:s=1600x900:d=2:r=10",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=1600x900:d=2:r=10",
          "-filter_complex",
          "[0:v][1:v]concat=n=2:v=1:a=0[v]",
          "-map",
          "[v]",
          "-c:v",
          "mpeg4",
          "-pix_fmt",
          "yuv420p",
          videoPath,
        ],
        { timeoutMs: 15_000 },
      );
      expect(gen.code).toBe(0);
      expect(existsSync(videoPath)).toBe(true);

      const meta = await probeVideoMetadata(videoPath);
      expect(meta).not.toBeNull();
      expect(meta?.width).toBe(1600);
      expect(meta?.height).toBe(900);
      expect(meta?.durationSec).toBeGreaterThanOrEqual(3.5);
      expect(meta?.hasAudio).toBe(false);

      const extracted = await extractVideoKeyframes(videoPath, { metadata: meta });
      expect(extracted.fallbackReason).toBeUndefined();
      expect(extracted.frames.length).toBeGreaterThanOrEqual(2);
      expect(extracted.frames.length).toBeLessThanOrEqual(MAX_VIDEO_KEYFRAMES);
      expect(extracted.frames[0]?.source).toBe("start");
      expect(extracted.frames[extracted.frames.length - 1]?.source).toBe("end");

      // Verify valid JPEG magic bytes AND verify long edge <= 1280px via real ffprobe
      const sampleOut = join(dir, "check-frame-0.jpg");
      const firstFrame = extracted.frames[0]!;
      expect(firstFrame.data[0]).toBe(0xff);
      expect(firstFrame.data[1]).toBe(0xd8);
      writeFileSync(sampleOut, firstFrame.data);
      const frameMeta = await probeVideoMetadata(sampleOut);
      expect(frameMeta?.width).toBe(1280);
      expect(frameMeta?.height).toBe(720);
    },
    30_000,
  );
});
