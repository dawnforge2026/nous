import * as acp from "@agentclientprotocol/sdk";
import { createHash } from "node:crypto";
import {
  allocateVideoKeyframeBudgets,
  DEFAULT_MAX_TOTAL_KEYFRAME_BYTES,
  extractVideoKeyframes,
  MAX_VIDEO_KEYFRAMES,
  materializeArtifact,
  probeVideoMetadata,
  type ExtractVideoKeyframesOptions,
  type ExtractVideoKeyframesResult,
  type MaterializeArtifactOptions,
  type MaterializedArtifactResult,
  type ProbeVideoMetadataOptions,
  type VideoKeyframeFallbackReason,
  type VideoMetadata,
} from "@nous/node-runtimes";
import type { ArtifactRef } from "@nous/protocol";
import { detectProviderFamily, type AcpProviderFamily } from "./acp-adapter.js";

export const MAX_INLINE_IMAGE_ARTIFACT_BYTES = 10 * 1024 * 1024;

export interface SupportsNativeVideoReadOptions {
  command?: string;
  explicitOverride?: boolean;
}

/**
 * Extensible provider capability policy for native local video inspection.
 * - `agy-acp` (`family === "agy"`): `true` (inspects materialized local video via native `read_file` VideoOptions; skips ffmpeg keyframe extraction).
 * - `claude-acp`, `codex-acp`, `pi-acp`, others: `false` (uses adaptive UI-bug keyframe extraction when `supportsImagePrompt` + `ffmpeg` are available).
 */
export function supportsNativeVideoRead(
  providerIdOrFamily: string | AcpProviderFamily | undefined,
  opts?: SupportsNativeVideoReadOptions,
): boolean {
  if (typeof opts?.explicitOverride === "boolean") {
    return opts.explicitOverride;
  }
  if (
    providerIdOrFamily === "agy" ||
    providerIdOrFamily === "claude" ||
    providerIdOrFamily === "codex" ||
    providerIdOrFamily === "pi" ||
    providerIdOrFamily === "gemini" ||
    providerIdOrFamily === "opencode" ||
    providerIdOrFamily === "custom"
  ) {
    return providerIdOrFamily === "agy";
  }
  return detectProviderFamily(providerIdOrFamily, opts?.command ?? "") === "agy";
}

export function formatBytesCompact(byteSize: number): string {
  if (!Number.isFinite(byteSize) || byteSize < 0) return "0 B";
  if (byteSize < 1024) return `${Math.trunc(byteSize)} B`;
  if (byteSize < 1024 * 1024) return `${(byteSize / 1024).toFixed(1)} KiB`;
  return `${(byteSize / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatVideoMetadataSummary(meta: VideoMetadata | null | undefined): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  if (typeof meta.durationSec === "number" && Number.isFinite(meta.durationSec)) {
    parts.push(`duration=${meta.durationSec.toFixed(1)}s`);
  }
  if (meta.width !== null && meta.height !== null) {
    parts.push(`resolution=${meta.width}x${meta.height}`);
  }
  if (meta.fps !== null) {
    parts.push(`fps=${meta.fps}`);
  }
  if (meta.codec) {
    parts.push(`codec=${meta.codec}`);
  }
  parts.push(`hasAudio=${meta.hasAudio ? "yes" : "no"}`);
  return parts.join(", ");
}

function describeFallbackReason(reason: VideoKeyframeFallbackReason | undefined): string {
  switch (reason) {
    case "ffmpeg_unavailable":
      return "ffmpeg is unavailable on this execution node";
    case "timeout":
      return "ffmpeg keyframe extraction timed out";
    case "aborted":
      return "keyframe extraction was cancelled";
    case "no_frames":
      return "no keyframes could be decoded";
    default:
      return "ffmpeg keyframe extraction failed";
  }
}

export interface BuildPromptContentBlocksOptions {
  providerId?: string;
  providerFamily?: AcpProviderFamily;
  command?: string;
  supportsNativeVideoRead?: boolean;
  sessionId?: string;
  artifactCacheDir?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  materializeArtifactFn?: (opts: MaterializeArtifactOptions) => Promise<MaterializedArtifactResult>;
  probeVideoMetadataFn?: (
    videoPath: string,
    opts?: ProbeVideoMetadataOptions,
  ) => Promise<VideoMetadata | null>;
  extractVideoKeyframesFn?: (
    videoPath: string,
    opts?: ExtractVideoKeyframesOptions,
  ) => Promise<ExtractVideoKeyframesResult>;
}

function isInlineImageCandidate(art: ArtifactRef, supportsImagePrompt: boolean): boolean {
  return (
    supportsImagePrompt &&
    art.mime.toLowerCase().startsWith("image/") &&
    Boolean(art.downloadUrl) &&
    art.byteSize <= MAX_INLINE_IMAGE_ARTIFACT_BYTES
  );
}

function isVideoArtifact(art: ArtifactRef): boolean {
  return art.mime.toLowerCase().startsWith("video/");
}

function pushResourceLink(blocks: acp.ContentBlock[], art: ArtifactRef): void {
  if (!art.downloadUrl) return;
  blocks.push({
    type: "resource_link",
    uri: art.downloadUrl,
    name: art.filename ?? art.artifactId,
    mimeType: art.mime,
  });
}

function buildNativeVideoTextBlock(
  art: ArtifactRef,
  mat: MaterializedArtifactResult,
  meta: VideoMetadata | null,
): string {
  const displayName = art.filename ?? mat.filename;
  const metaLine = formatVideoMetadataSummary(meta);
  const lines = [
    "[Attached Video (Materialized Locally)]",
    `- filename: ${displayName}`,
    `- localPath: ${mat.localPath}`,
    `- mime: ${art.mime}`,
    `- size: ${formatBytesCompact(mat.byteSize)} (${mat.byteSize} bytes)`,
  ];
  if (metaLine) {
    lines.push(`- video: ${metaLine}`);
  }
  lines.push(
    "- note: This video is stored locally on disk and can be inspected directly with native file/video reading tools (e.g. `read_file` with `VideoOptions` for frames, audio, transcript, and targeted time-window zoom-in).",
  );
  return lines.join("\n");
}

function buildVideoKeyframeManifestBlock(
  art: ArtifactRef,
  mat: MaterializedArtifactResult,
  extraction: ExtractVideoKeyframesResult,
): string {
  const displayName = art.filename ?? mat.filename;
  const metaLine = formatVideoMetadataSummary(extraction.metadata);
  const lines = [
    "[Attached Video Keyframes]",
    `- filename: ${displayName}`,
    `- localPath: ${mat.localPath}`,
    `- mime: ${art.mime}`,
    `- size: ${formatBytesCompact(mat.byteSize)} (${mat.byteSize} bytes)`,
  ];
  if (metaLine) {
    lines.push(`- video: ${metaLine}`);
  }
  lines.push(`- keyframes (${extraction.frames.length} extracted, chronological):`);
  for (const frame of extraction.frames) {
    lines.push(`  - Frame ${frame.index} @ ${frame.timestampLabel}`);
  }
  lines.push(
    `- note: Keyframes are attached below in chronological order. The original video is materialized locally at ${mat.localPath} if you need targeted ffmpeg inspection on a specific time window.`,
  );
  return lines.join("\n");
}

function buildVideoFallbackTextBlock(
  art: ArtifactRef,
  mat: MaterializedArtifactResult,
  meta: VideoMetadata | null,
  reasonText: string,
): string {
  const displayName = art.filename ?? mat.filename;
  const metaLine = formatVideoMetadataSummary(meta);
  const lines = [
    "[Attached Video (Materialized Locally)]",
    `- filename: ${displayName}`,
    `- localPath: ${mat.localPath}`,
    `- mime: ${art.mime}`,
    `- size: ${formatBytesCompact(mat.byteSize)} (${mat.byteSize} bytes)`,
  ];
  if (metaLine) {
    lines.push(`- video: ${metaLine}`);
  }
  lines.push(
    `- note: Inline video keyframes were not attached (${reasonText}). The original video is stored locally on disk at ${mat.localPath}.`,
  );
  return lines.join("\n");
}

function buildMaterializedFileTextBlock(
  art: ArtifactRef,
  mat: MaterializedArtifactResult,
): string {
  const displayName = art.filename ?? mat.filename;
  return [
    "[Attached File (Materialized Locally)]",
    `- filename: ${displayName}`,
    `- localPath: ${mat.localPath}`,
    `- mime: ${art.mime}`,
    `- size: ${formatBytesCompact(mat.byteSize)} (${mat.byteSize} bytes)`,
    "- note: This artifact is stored locally on disk and can be read directly at `localPath`.",
  ].join("\n");
}

/**
 * Builds ACP `ContentBlock[]` for `session/prompt`:
 * - Small images (<= 10 MiB) on image-capable providers -> native ACP `image` block (SHA-256 verified).
 * - Non-inline-image artifacts (videos, audio, PDFs, generic files, oversized images > 10 MiB)
 *   -> materialized into the isolated node artifact cache (SHA-256 verified).
 * - Videos on native-video providers (`agy-acp`): local path + `ffprobe` metadata + native tool hint (NO ffmpeg keyframe extraction).
 * - Videos on non-native-video providers (`claude-acp`, `codex-acp`, `pi-acp`, etc.):
 *   adaptive UI-bug keyframe extraction (<= 12 frames total, first+last frame guarantee, 1280px max long edge,
 *   chronological timestamp manifest + original `localPath`) with graceful fallback when `ffmpeg` is absent/errors.
 */
export async function buildPromptContentBlocks(
  textBlocks: string | readonly string[],
  artifacts: ArtifactRef[] | undefined,
  supportsImagePrompt: boolean,
  opts: BuildPromptContentBlocksOptions = {},
): Promise<acp.ContentBlock[]> {
  const texts = typeof textBlocks === "string" ? [textBlocks] : [...textBlocks];
  const blocks: acp.ContentBlock[] = texts.map((text) => ({ type: "text", text }));
  if (!artifacts || artifacts.length === 0) return blocks;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const materializeFn = opts.materializeArtifactFn ?? materializeArtifact;
  const probeVideoFn = opts.probeVideoMetadataFn ?? probeVideoMetadata;
  const extractKeyframesFn = opts.extractVideoKeyframesFn ?? extractVideoKeyframes;
  const nativeVideo = supportsNativeVideoRead(opts.providerFamily ?? opts.providerId, {
    command: opts.command,
    explicitOverride: opts.supportsNativeVideoRead,
  });

  // Pre-materialize non-inline-image artifacts and probe video metadata so multi-video turns
  // can allocate bounded per-video keyframe budgets across the whole turn (total <= 12 frames).
  interface PreparedArtifact {
    artifact: ArtifactRef;
    inlineImageCandidate: boolean;
    materialized: MaterializedArtifactResult | null;
    videoMetadata: VideoMetadata | null;
  }

  const prepared: PreparedArtifact[] = [];
  for (const art of artifacts) {
    if (isInlineImageCandidate(art, supportsImagePrompt)) {
      prepared.push({
        artifact: art,
        inlineImageCandidate: true,
        materialized: null,
        videoMetadata: null,
      });
      continue;
    }

    let materialized: MaterializedArtifactResult | null = null;
    let videoMetadata: VideoMetadata | null = null;

    if (art.downloadUrl) {
      try {
        materialized = await materializeFn({
          artifact: art,
          sessionId: opts.sessionId,
          cacheRoot: opts.artifactCacheDir,
          signal: opts.signal,
          fetchImpl,
        });
      } catch {
        materialized = null;
      }
    }

    if (materialized && isVideoArtifact(art)) {
      try {
        videoMetadata = await probeVideoFn(materialized.localPath, {
          signal: opts.signal,
        });
      } catch {
        videoMetadata = null;
      }
    }

    prepared.push({
      artifact: art,
      inlineImageCandidate: false,
      materialized,
      videoMetadata,
    });
  }

  // Allocate bounded keyframe frame counts across all materialized videos in this turn
  // when routing to a non-native-video image-capable provider.
  const videoIndicesForKeyframes: number[] = [];
  if (!nativeVideo && supportsImagePrompt) {
    for (let i = 0; i < prepared.length; i++) {
      const entry = prepared[i]!;
      if (entry.materialized && isVideoArtifact(entry.artifact)) {
        videoIndicesForKeyframes.push(i);
      }
    }
  }
  const keyframeBudgetsByIndex = new Map<number, number>();
  if (videoIndicesForKeyframes.length > 0) {
    const durations = videoIndicesForKeyframes.map(
      (idx) => prepared[idx]!.videoMetadata?.durationSec ?? null,
    );
    const budgets = allocateVideoKeyframeBudgets(durations, MAX_VIDEO_KEYFRAMES);
    for (let j = 0; j < videoIndicesForKeyframes.length; j++) {
      keyframeBudgetsByIndex.set(videoIndicesForKeyframes[j]!, budgets[j] ?? 0);
    }
  }

  let remainingKeyframeBytes = DEFAULT_MAX_TOTAL_KEYFRAME_BYTES;

  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i]!;
    const art = entry.artifact;

    if (entry.inlineImageCandidate && art.downloadUrl) {
      try {
        const res = await fetchImpl(art.downloadUrl, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const actualSha = createHash("sha256").update(buf).digest("hex");
          if (!art.sha256 || actualSha === art.sha256.toLowerCase()) {
            blocks.push({
              type: "image",
              data: buf.toString("base64"),
              mimeType: art.mime,
              uri: art.downloadUrl,
            });
            continue;
          }
        }
      } catch {
        // Fall back gracefully to resource_link so transient fetch failures never abort the turn
      }
      pushResourceLink(blocks, art);
      continue;
    }

    const mat = entry.materialized;
    if (!mat) {
      pushResourceLink(blocks, art);
      continue;
    }

    if (isVideoArtifact(art)) {
      if (nativeVideo) {
        blocks.push({
          type: "text",
          text: buildNativeVideoTextBlock(art, mat, entry.videoMetadata),
        });
        pushResourceLink(blocks, art);
        continue;
      }

      if (!supportsImagePrompt) {
        blocks.push({
          type: "text",
          text: buildVideoFallbackTextBlock(
            art,
            mat,
            entry.videoMetadata,
            "provider does not advertise inline image prompt support",
          ),
        });
        pushResourceLink(blocks, art);
        continue;
      }

      const frameBudget = keyframeBudgetsByIndex.get(i) ?? 0;
      if (frameBudget <= 0 || remainingKeyframeBytes <= 0) {
        blocks.push({
          type: "text",
          text: buildVideoFallbackTextBlock(
            art,
            mat,
            entry.videoMetadata,
            "turn inline keyframe budget was exhausted by earlier videos",
          ),
        });
        pushResourceLink(blocks, art);
        continue;
      }

      let extraction: ExtractVideoKeyframesResult;
      try {
        extraction = await extractKeyframesFn(mat.localPath, {
          metadata: entry.videoMetadata,
          maxFrames: frameBudget,
          maxTotalBytes: remainingKeyframeBytes,
          signal: opts.signal,
        });
      } catch {
        extraction = {
          frames: [],
          metadata: entry.videoMetadata,
          fallbackReason: "extraction_failed",
        };
      }

      if (extraction.frames.length > 0) {
        const usedBytes = extraction.frames.reduce((acc, f) => acc + f.byteSize, 0);
        remainingKeyframeBytes = Math.max(0, remainingKeyframeBytes - usedBytes);
        blocks.push({
          type: "text",
          text: buildVideoKeyframeManifestBlock(art, mat, extraction),
        });
        for (const frame of extraction.frames) {
          blocks.push({
            type: "image",
            data: frame.data.toString("base64"),
            mimeType: frame.mimeType,
          });
        }
        pushResourceLink(blocks, art);
      } else {
        blocks.push({
          type: "text",
          text: buildVideoFallbackTextBlock(
            art,
            mat,
            extraction.metadata ?? entry.videoMetadata,
            describeFallbackReason(extraction.fallbackReason),
          ),
        });
        pushResourceLink(blocks, art);
      }
      continue;
    }

    // Non-video materialized files (PDF, audio, logs, docs, oversized images > 10 MiB)
    blocks.push({
      type: "text",
      text: buildMaterializedFileTextBlock(art, mat),
    });
    pushResourceLink(blocks, art);
  }

  return blocks;
}
