import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Context } from "hono";
import { z } from "zod";
import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  ObservatoryRangeSchema,
  SubmitTurnRequestSchema,
  type ObservatoryRange,
} from "@nous/protocol";
import { isLoopbackRemoteAddress } from "../desktop-cua-helpers.js";

export const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export const MAX_ARTIFACT_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_ARTIFACT_PRUNE_INTERVAL_MS = 10 * 60_000;

export const INLINE_SAFE_ARTIFACT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const INLINE_SAFE_VIDEO_ARTIFACT_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

export const INLINE_SAFE_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
  "audio/aac",
  "audio/flac",
]);

export const DIRECT_MEDIA_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB (direct LAN)
export const RELAY_MEDIA_STREAM_CHUNK_BYTES = 512 * 1024; // 512 KiB (E2EE Relay)
export const MIN_MEDIA_STREAM_CHUNK_BYTES = 4 * 1024; // 4 KiB lower bound
export const MAX_MEDIA_STREAM_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap

export function clampMediaStreamChunkBytes(rawBytes: number | undefined, fallback: number): number {
  if (typeof rawBytes !== "number" || !Number.isFinite(rawBytes) || rawBytes <= 0) {
    return fallback;
  }
  return Math.max(
    MIN_MEDIA_STREAM_CHUNK_BYTES,
    Math.min(MAX_MEDIA_STREAM_CHUNK_BYTES, Math.trunc(rawBytes)),
  );
}

export function resolveMediaStreamChunkBytes(opts: {
  isRelay: boolean;
  relayOverrideBytes?: number;
  directOverrideBytes?: number;
}): number {
  if (opts.isRelay) {
    return clampMediaStreamChunkBytes(opts.relayOverrideBytes, RELAY_MEDIA_STREAM_CHUNK_BYTES);
  }
  return clampMediaStreamChunkBytes(opts.directOverrideBytes, DIRECT_MEDIA_STREAM_CHUNK_BYTES);
}

export type ParsedSingleByteRange =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "valid"; start: number; end: number };

/**
 * Parses a single HTTP `Range: bytes=<start>-<end>` header per RFC 9110 §14.1.2.
 * Supports explicit (`0-1023`), open-ended (`1024-`), and suffix (`-512`) byte ranges.
 */
export function parseSingleByteRange(
  rangeHeader: string | undefined,
  totalBytes: number,
): ParsedSingleByteRange {
  if (!rangeHeader || !rangeHeader.trim()) {
    return { kind: "none" };
  }
  const match = /^bytes=(.+)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { kind: "none" };
  }
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    return { kind: "unsatisfiable" };
  }
  const spec = match[1]!.trim();
  const rangeMatch = /^(\d*)-(\d*)$/.exec(spec);
  if (!rangeMatch) {
    return { kind: "unsatisfiable" };
  }
  const [, startStr, endStr] = rangeMatch;
  if (!startStr && !endStr) {
    return { kind: "unsatisfiable" };
  }

  // Suffix range: bytes=-<suffixLen>
  if (!startStr && endStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalBytes - suffixLen);
    return { kind: "valid", start, end: totalBytes - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: "unsatisfiable" };
  }

  // Open-ended range: bytes=<start>-
  if (!endStr) {
    return { kind: "valid", start, end: totalBytes - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "valid", start, end: Math.min(rawEnd, totalBytes - 1) };
}

export const gzipAsync = promisify(gzip);
export const HUB_JSON_GZIP_MIN_BYTES = 2048;

export { SubmitTurnRequestSchema };

export const WorkstreamBindSessionBodySchema = z.object({
  sessionId: z.string().trim().min(1, "sessionId is required"),
  includeSubtree: z.boolean().optional(),
});

export const DismissFailedJobsBodySchema = z.object({
  jobIds: z.array(z.string().trim().min(1)).optional(),
});

export function acceptsGzipEncoding(header: string | undefined): boolean {
  if (!header) return false;
  for (const rawPart of header.split(",")) {
    const [rawEnc, ...params] = rawPart.trim().toLowerCase().split(";");
    if (rawEnc?.trim() !== "gzip") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k === "q" && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

export function normalizeMimeBase(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function sanitizeDownloadFilename(raw: string | undefined, fallback: string): string {
  const base = (raw ?? "")
    .replace(/[\r\n\0]/g, "")
    .replace(/["\\/;]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim()
    .slice(0, 128);
  return base || fallback;
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function isWildcardBindHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "0.0.0.0" || h === "::" || h === "[::]";
}

export function isLoopbackBindHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function extractFirstNonHeadingParagraph(markdown: string, maxChars = 240): string | null {
  const trimmed = markdown.trim();
  if (!trimmed) return null;
  let body = trimmed;
  if (body.startsWith("---")) {
    const endFm = body.indexOf("\n---", 3);
    if (endFm > 0) {
      body = body.slice(endFm + 4).trim();
    }
  }
  const lines = body.split(/\r?\n/);
  const para: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (para.length > 0) break;
      continue;
    }
    if (para.length === 0 && (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line))) {
      continue;
    }
    if (para.length > 0 && /^#{1,6}\s/.test(line)) {
      break;
    }
    para.push(line);
  }
  const joined = para.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return null;
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function extractMinimalBriefExcerpt(briefMd: string, maxChars = 600): string {
  const trimmed = briefMd.trim();
  if (!trimmed) return "";
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length === 0) return "";
  let excerpt = paragraphs[0]!;
  // If first block is purely a Markdown heading, include the following paragraph too
  if (/^#{1,6}\s/.test(excerpt) && !excerpt.includes("\n") && paragraphs.length > 1) {
    excerpt = `${excerpt}\n\n${paragraphs[1]!}`;
  }
  if (excerpt.length <= maxChars) return excerpt;
  return `${excerpt.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  const suffix = "\n…(truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf-8");
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return `${out.trimEnd()}${suffix}`;
}

export function parseWorkstreamStatusFilter(raw: string | undefined): "active" | "archived" | "all" | null {
  if (!raw || !raw.trim()) return "all";
  const norm = raw.trim().toLowerCase();
  if (norm === "active" || norm === "archived" || norm === "all") return norm;
  return null;
}

export function parseObservatoryQuery(
  rawRange?: string,
  rawRangeHours?: string,
): { range?: ObservatoryRange; rangeHours?: number } {
  let rangeHours: number | undefined;
  if (rawRangeHours !== undefined && rawRangeHours.trim() !== "") {
    const hours = Number(rawRangeHours.trim());
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365 * 5) {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        `Invalid rangeHours "${rawRangeHours}": must be a positive number`,
      );
    }
    rangeHours = hours;
  }
  let range: ObservatoryRange | undefined;
  if (rawRange !== undefined && rawRange.trim() !== "") {
    const norm = rawRange.trim().toLowerCase();
    const parsed = ObservatoryRangeSchema.safeParse(norm);
    if (!parsed.success) {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        `Invalid range "${rawRange}": expected today, 24h, 7d, 30d, or all`,
      );
    }
    range = parsed.data;
  }
  return {
    ...(range ? { range } : {}),
    ...(rangeHours !== undefined ? { rangeHours } : {}),
  };
}

export function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return tryParseJsonObject(JSON.parse(trimmed) as unknown);
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          const inner = tryParseJsonObject(rec.text);
          if (inner) return inner;
        }
      }
    }
    return null;
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      const inner = tryParseJsonObject(rec.content);
      if (inner) return inner;
    }
    return rec;
  }
  return null;
}

export function extractDelegationLinkageFromRaw(
  raw: unknown,
  opts?: { allowTargetSessionId?: boolean; excludeSessionId?: string },
): { delegatedSessionId?: string; batchId?: string; explicitDelegateCategory?: boolean } {
  const rec = tryParseJsonObject(raw);
  if (!rec) return {};
  const allowTarget = opts?.allowTargetSessionId === true;
  const explicitDelegateCategory = rec.toolCategory === "delegate";
  let delegatedSessionId =
    typeof rec.delegatedSessionId === "string" && rec.delegatedSessionId.trim().length > 0
      ? rec.delegatedSessionId.trim()
      : typeof rec.childSessionId === "string" && rec.childSessionId.trim().length > 0
        ? rec.childSessionId.trim()
        : allowTarget &&
            typeof rec.targetSessionId === "string" &&
            rec.targetSessionId.trim().length > 0
          ? rec.targetSessionId.trim()
          : undefined;
  if (!delegatedSessionId && Array.isArray(rec.tasks)) {
    for (const t of rec.tasks) {
      if (t && typeof t === "object" && !Array.isArray(t)) {
        const taskRec = t as Record<string, unknown>;
        const sid =
          typeof taskRec.delegatedSessionId === "string" && taskRec.delegatedSessionId.trim().length > 0
            ? taskRec.delegatedSessionId.trim()
            : typeof taskRec.childSessionId === "string" && taskRec.childSessionId.trim().length > 0
              ? taskRec.childSessionId.trim()
              : undefined;
        if (sid) {
          delegatedSessionId = sid;
          break;
        }
      }
    }
  }
  if (delegatedSessionId && opts?.excludeSessionId && delegatedSessionId === opts.excludeSessionId) {
    delegatedSessionId = undefined;
  }
  const batchId =
    typeof rec.batchId === "string" && rec.batchId.trim().length > 0 ? rec.batchId.trim() : undefined;
  return {
    ...(delegatedSessionId ? { delegatedSessionId } : {}),
    ...(batchId ? { batchId } : {}),
    ...(explicitDelegateCategory ? { explicitDelegateCategory: true } : {}),
  };
}

export function sanitizeTextForClosure(text: string): string {
  return redactSecrets(text);
}

export function extractBindingChannelMeta(
  meta: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return meta.channelMeta && typeof meta.channelMeta === "object" && !Array.isArray(meta.channelMeta)
    ? (meta.channelMeta as Record<string, unknown>)
    : undefined;
}

/**
 * Strictly parses an HTTP JSON request body as a plain JSON object (`Record<string, unknown>`).
 * Rejects malformed JSON, `null`, arrays, and primitives with HTTP 400 `VALIDATION_ERROR`.
 */
export async function parseJsonObjectBody(
  c: Context,
  opts?: { allowEmpty?: boolean },
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const rawText = await c.req.text();
  if (!rawText.trim()) {
    if (opts?.allowEmpty) {
      return { ok: true, value: {} };
    }
    return {
      ok: false,
      response: c.json(
        { error: "VALIDATION_ERROR", message: "JSON object request body is required" },
        400,
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      response: c.json(
        {
          error: "VALIDATION_ERROR",
          message: err instanceof Error ? err.message : "Request body must be valid JSON",
        },
        400,
      ),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: c.json(
        { error: "VALIDATION_ERROR", message: "Request body must be a JSON object" },
        400,
      ),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Validates an HTTP `Host` header value as a bare `host[:port]` (IPv4, IPv6 `[::1]`, or hostname)
 * with zero path, userinfo, query, fragment, whitespace, or control characters.
 */
export function parseSafeRequestHost(rawHost: string | undefined): string | null {
  const trimmed = rawHost?.trim() ?? "";
  if (!trimmed || trimmed.length > 255) return null;
  if (/[\s\x00-\x1f\x7f\\/@?#]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (
    parsed.pathname !== "/" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const expectedHost =
    parsed.port === "" && trimmed.toLowerCase().endsWith(":80")
      ? `${parsed.hostname}:80`
      : parsed.host;
  if (expectedHost.toLowerCase() !== trimmed.toLowerCase()) {
    return null;
  }
  return trimmed;
}

interface NodeIncomingSocketLike {
  remoteAddress?: string;
  encrypted?: boolean;
}

function getRequestNodeSocket(c: Context): NodeIncomingSocketLike | undefined {
  const env = c.env as { incoming?: { socket?: NodeIncomingSocketLike } } | undefined;
  return env?.incoming?.socket;
}

/**
 * Unified HTTPS detection for HTTP routes (cookies, CORS scheme matching):
 * - Direct TLS socket (`socket.encrypted`) or `https://` request URL
 * - `X-Forwarded-Proto: https` ONLY when the TCP peer is a trusted loopback reverse proxy
 */
export function isRequestHttps(c: Context): boolean {
  const socket = getRequestNodeSocket(c);
  if (socket?.encrypted) return true;
  if (c.req.url.trim().toLowerCase().startsWith("https://")) return true;
  const xfProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (xfProto === "https" && isLoopbackRemoteAddress(socket?.remoteAddress)) {
    return true;
  }
  return false;
}

export function getRequestScheme(c: Context): "http:" | "https:" {
  return isRequestHttps(c) ? "https:" : "http:";
}

export function getRequestClientIp(c: Context): string {
  const socket = getRequestNodeSocket(c);
  const remote = socket?.remoteAddress?.trim() || "";
  if (isLoopbackRemoteAddress(remote)) {
    const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (xff) return xff;
  }
  return remote || "unknown";
}

/**
 * Bounded per-key sliding-window rate limiter for pre-auth endpoints.
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxKeys: number;

  constructor(opts?: { windowMs?: number; maxAttempts?: number; maxKeys?: number }) {
    this.windowMs = Math.max(1_000, opts?.windowMs ?? 60_000);
    this.maxAttempts = Math.max(1, opts?.maxAttempts ?? 15);
    this.maxKeys = Math.max(16, opts?.maxKeys ?? 4096);
  }

  private pruneKey(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) return [];
    const cutoff = now - this.windowMs;
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.buckets.delete(key);
    } else if (kept.length !== existing.length) {
      this.buckets.set(key, kept);
    }
    return kept;
  }

  public check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const kept = this.pruneKey(key, now);
    if (kept.length >= this.maxAttempts) {
      const oldest = kept[0]!;
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - now);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  public record(key: string, now = Date.now()): void {
    const kept = this.pruneKey(key, now);
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      // Prune expired buckets first, then evict oldest key
      const cutoff = now - this.windowMs;
      for (const [k, stamps] of this.buckets.entries()) {
        if (stamps.every((ts) => ts <= cutoff)) {
          this.buckets.delete(k);
        }
      }
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
    }
    kept.push(now);
    this.buckets.set(key, kept);
  }
}
