import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRef } from "@nous/protocol";
import type { ExtractedVideoKeyframe, VideoMetadata } from "@nous/node-runtimes";
import { buildPromptContentBlocks, supportsNativeVideoRead } from "./artifact-prompt.js";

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

function makeFakeKeyframe(
  index: number,
  timestampSec: number,
  timestampLabel: string,
  source: ExtractedVideoKeyframe["source"],
): ExtractedVideoKeyframe {
  const data = Buffer.from(`fake-jpeg-frame-${index}-${timestampLabel}`);
  return {
    index,
    timestampSec,
    timestampLabel,
    mimeType: "image/jpeg",
    data,
    byteSize: data.byteLength,
    source,
  };
}

describe("Provider-Aware Artifact Materialization & Video Routing", () => {
  it("classifies native video read capability accurately across providers", () => {
    expect(supportsNativeVideoRead("agy-acp")).toBe(true);
    expect(supportsNativeVideoRead("agy")).toBe(true);
    expect(supportsNativeVideoRead("claude-acp")).toBe(false);
    expect(supportsNativeVideoRead("codex-acp")).toBe(false);
    expect(supportsNativeVideoRead("pi-acp")).toBe(false);
    expect(supportsNativeVideoRead("gemini-cli")).toBe(false);
    expect(supportsNativeVideoRead("opencode")).toBe(false);
    expect(supportsNativeVideoRead("custom-provider")).toBe(false);
    expect(supportsNativeVideoRead("custom-provider", { explicitOverride: true })).toBe(true);
    expect(supportsNativeVideoRead("agy-acp", { explicitOverride: false })).toBe(false);
  });

  it("routes video artifacts for agy-acp to native local read with metadata and skips ffmpeg keyframe extraction", async () => {
    const cacheDir = makeTempDir("nous-acp-agy-vid-");
    const videoBytes = Buffer.from("synthetic-agy-video-bytes");
    const videoSha = createHash("sha256").update(videoBytes).digest("hex");
    const token = "signed_secret_token_agy_999";

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/bug.mp4")) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(videoBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };

    const extractSpy = vi.fn();
    const probeSpy = vi.fn(async (): Promise<VideoMetadata> => ({
      durationSec: 14.5,
      width: 1920,
      height: 1080,
      fps: 30,
      hasAudio: true,
      codec: "h264",
    }));

    try {
      const artifact: ArtifactRef = {
        artifactId: "art_vid_agy",
        mime: "video/mp4",
        byteSize: videoBytes.byteLength,
        sha256: videoSha,
        filename: "ui-crash.mp4",
        downloadUrl: `http://127.0.0.1:${addr.port}/bug.mp4?token=${token}`,
      };

      const blocks = await buildPromptContentBlocks(
        ["Find why the modal froze"],
        [artifact],
        true,
        {
          providerId: "agy-acp",
          sessionId: "sess_agy_1",
          artifactCacheDir: cacheDir,
          probeVideoMetadataFn: probeSpy,
          extractVideoKeyframesFn: extractSpy,
        },
      );

      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(extractSpy).not.toHaveBeenCalled();
      expect(blocks.filter((b) => b.type === "image")).toHaveLength(0);

      const textBlocks = blocks.filter(
        (b): b is Extract<typeof b, { type: "text" }> => b.type === "text",
      );
      expect(textBlocks).toHaveLength(2);
      const attachmentText = textBlocks[1]!.text;
      expect(attachmentText).toContain("[Attached Video (Materialized Locally)]");
      expect(attachmentText).toContain("ui-crash.mp4");
      expect(attachmentText).toContain("duration=14.5s");
      expect(attachmentText).toContain("resolution=1920x1080");
      expect(attachmentText).toContain("hasAudio=yes");
      expect(attachmentText).toContain("VideoOptions");
      expect(attachmentText).not.toContain(token);

      const localPathMatch = /- localPath:\s*(.+)/.exec(attachmentText);
      expect(localPathMatch?.[1]).toBeTruthy();
      const localPath = localPathMatch![1]!.trim();
      expect(existsSync(localPath)).toBe(true);
      expect(readFileSync(localPath).equals(videoBytes)).toBe(true);

      const linkBlock = blocks.find((b) => b.type === "resource_link");
      expect(linkBlock).toMatchObject({
        type: "resource_link",
        name: "ui-crash.mp4",
        mimeType: "video/mp4",
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("routes video artifacts for claude-acp, codex-acp, and pi-acp to adaptive keyframes with chronological manifest + original localPath", async () => {
    const cacheDir = makeTempDir("nous-acp-kf-vid-");
    const videoBytes = Buffer.from("synthetic-keyframe-video-bytes");
    const videoSha = createHash("sha256").update(videoBytes).digest("hex");

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/screen.mov")) {
        res.writeHead(200, { "content-type": "video/quicktime" });
        res.end(videoBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };

    try {
      for (const providerId of ["claude-acp", "codex-acp", "pi-acp"] as const) {
        const frames = [
          makeFakeKeyframe(1, 0, "00:00.0", "start"),
          makeFakeKeyframe(2, 3.2, "00:03.2", "scene"),
          makeFakeKeyframe(3, 8.85, "00:08.9", "end"),
        ];
        const meta: VideoMetadata = {
          durationSec: 9.0,
          width: 1440,
          height: 900,
          fps: 30,
          hasAudio: false,
          codec: "h264",
        };
        const extractSpy = vi.fn(async () => ({ frames, metadata: meta }));

        const blocks = await buildPromptContentBlocks(
          ["Diagnose the toast error"],
          [
            {
              artifactId: `art_${providerId}`,
              mime: "video/quicktime",
              byteSize: videoBytes.byteLength,
              sha256: videoSha,
              filename: "toast-bug.mov",
              downloadUrl: `http://127.0.0.1:${addr.port}/screen.mov?token=tok_${providerId}`,
            },
          ],
          true,
          {
            providerId,
            sessionId: `sess_${providerId}`,
            artifactCacheDir: cacheDir,
            probeVideoMetadataFn: async () => meta,
            extractVideoKeyframesFn: extractSpy,
          },
        );

        expect(extractSpy).toHaveBeenCalledTimes(1);
        const imageBlocks = blocks.filter(
          (b): b is Extract<typeof b, { type: "image" }> => b.type === "image",
        );
        expect(imageBlocks).toHaveLength(3);
        expect(imageBlocks.every((img) => img.mimeType === "image/jpeg")).toBe(true);

        const manifestText = blocks
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        expect(manifestText).toContain("[Attached Video Keyframes]");
        expect(manifestText).toContain("Frame 1 @ 00:00.0");
        expect(manifestText).toContain("Frame 2 @ 00:03.2");
        expect(manifestText).toContain("Frame 3 @ 00:08.9");
        expect(manifestText).toContain("localPath:");
        expect(manifestText).not.toContain(`tok_${providerId}`);
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("gracefully falls back to localPath + note when ffmpeg is missing or fails, and materializes non-video files (PDF/audio/oversized images)", async () => {
    const cacheDir = makeTempDir("nous-acp-fallback-");
    const videoBytes = Buffer.from("video-without-ffmpeg");
    const videoSha = createHash("sha256").update(videoBytes).digest("hex");
    const pdfBytes = Buffer.from("%PDF-1.7 sample document");
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/clip.mp4")) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(videoBytes);
        return;
      }
      if (req.url?.startsWith("/report.pdf")) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdfBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };

    try {
      const blocks = await buildPromptContentBlocks(
        ["Review both files"],
        [
          {
            artifactId: "art_v_nof",
            mime: "video/mp4",
            byteSize: videoBytes.byteLength,
            sha256: videoSha,
            filename: "clip.mp4",
            downloadUrl: `http://127.0.0.1:${addr.port}/clip.mp4`,
          },
          {
            artifactId: "art_pdf_mat",
            mime: "application/pdf",
            byteSize: pdfBytes.byteLength,
            sha256: pdfSha,
            filename: "report.pdf",
            downloadUrl: `http://127.0.0.1:${addr.port}/report.pdf`,
          },
        ],
        true,
        {
          providerId: "claude-acp",
          sessionId: "sess_fb",
          artifactCacheDir: cacheDir,
          probeVideoMetadataFn: async () => null,
          extractVideoKeyframesFn: async () => ({
            frames: [],
            metadata: null,
            fallbackReason: "ffmpeg_unavailable",
          }),
        },
      );

      expect(blocks.filter((b) => b.type === "image")).toHaveLength(0);
      const joinedText = blocks
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n---\n");
      expect(joinedText).toContain("ffmpeg is unavailable");
      expect(joinedText).toContain("clip.mp4");
      expect(joinedText).toContain("[Attached File (Materialized Locally)]");
      expect(joinedText).toContain("report.pdf");
      expect(blocks.filter((b) => b.type === "resource_link")).toHaveLength(2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("materializes oversized images (> 10 MiB) locally and scales multi-video keyframe budgets to <= 12 total frames", async () => {
    const cacheDir = makeTempDir("nous-acp-multi-vid-");
    const vid1Bytes = Buffer.from("video-1-payload");
    const vid2Bytes = Buffer.from("video-2-payload");
    const hugeImgPayload = Buffer.from("fake-oversized-png-bytes");
    const vid1Sha = createHash("sha256").update(vid1Bytes).digest("hex");
    const vid2Sha = createHash("sha256").update(vid2Bytes).digest("hex");
    const hugeImgSha = createHash("sha256").update(hugeImgPayload).digest("hex");

    const server = createServer((req, res) => {
      if (req.url?.startsWith("/v1.mp4")) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(vid1Bytes);
        return;
      }
      if (req.url?.startsWith("/v2.mp4")) {
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(vid2Bytes);
        return;
      }
      if (req.url?.startsWith("/huge.png")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(hugeImgPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };

    const requestedMaxFrames: number[] = [];
    try {
      const blocks = await buildPromptContentBlocks(
        ["Compare both videos and the large diagram"],
        [
          {
            artifactId: "art_v1",
            mime: "video/mp4",
            byteSize: vid1Bytes.byteLength,
            sha256: vid1Sha,
            filename: "before.mp4",
            downloadUrl: `http://127.0.0.1:${addr.port}/v1.mp4`,
          },
          {
            artifactId: "art_v2",
            mime: "video/mp4",
            byteSize: vid2Bytes.byteLength,
            sha256: vid2Sha,
            filename: "after.mp4",
            downloadUrl: `http://127.0.0.1:${addr.port}/v2.mp4`,
          },
          {
            artifactId: "art_huge_img",
            mime: "image/png",
            byteSize: 12 * 1024 * 1024, // > 10 MiB inline image limit
            sha256: hugeImgSha,
            filename: "architecture.png",
            downloadUrl: `http://127.0.0.1:${addr.port}/huge.png`,
          },
        ],
        true,
        {
          providerId: "codex-acp",
          sessionId: "sess_multi",
          artifactCacheDir: cacheDir,
          probeVideoMetadataFn: async () => ({
            durationSec: 45,
            width: 1920,
            height: 1080,
            fps: 30,
            hasAudio: false,
            codec: "h264",
          }),
          extractVideoKeyframesFn: async (_path, opts) => {
            const budget = opts?.maxFrames ?? 0;
            requestedMaxFrames.push(budget);
            const frames = Array.from({ length: budget }, (_, idx) =>
              makeFakeKeyframe(idx + 1, idx * 2, `00:0${idx}.0`, idx === 0 ? "start" : "uniform"),
            );
            return { frames, metadata: opts?.metadata ?? null };
          },
        },
      );

      expect(requestedMaxFrames).toHaveLength(2);
      expect(requestedMaxFrames[0]! + requestedMaxFrames[1]!).toBeLessThanOrEqual(12);
      expect(blocks.filter((b) => b.type === "image")).toHaveLength(
        requestedMaxFrames[0]! + requestedMaxFrames[1]!,
      );

      const textJoined = blocks
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      expect(textJoined).toContain("[Attached File (Materialized Locally)]");
      expect(textJoined).toContain("architecture.png");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
