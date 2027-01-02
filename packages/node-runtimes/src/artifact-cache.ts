import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ArtifactRef } from "@nous/protocol";

export const DEFAULT_ARTIFACT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ARTIFACT_CACHE_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_ARTIFACT_CACHE_GC_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_ARTIFACT_DOWNLOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_ARTIFACT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB
const ORPHAN_TMP_TTL_MS = 60 * 60 * 1000; // 1 hour

const SAFE_EXTENSION_RE = /^\.[a-z0-9]{1,10}$/i;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SENSITIVE_URL_QUERY_KEY_RE =
  /^(?:token|sig|signature|auth|key|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|password|passwd|credential|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/x-m4v": ".m4v",
  "video/mpeg": ".mpeg",
  "video/3gpp": ".3gp",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".weba",
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/svg+xml": ".svg",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

export interface MaterializeArtifactOptions {
  artifact: ArtifactRef;
  sessionId?: string;
  cacheRoot?: string;
  profileRootDir?: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface MaterializedArtifactResult {
  artifactId: string;
  localPath: string;
  byteSize: number;
  sha256: string;
  mime: string;
  filename: string;
  cacheHit: boolean;
}

export interface PruneArtifactCacheOptions {
  cacheRoot: string;
  ttlMs?: number;
  maxTotalBytes?: number;
  nowMs?: number;
  logger?: (message: string) => void;
}

export interface PruneArtifactCacheResult {
  scannedFiles: number;
  prunedByTtl: string[];
  prunedBySize: string[];
  reclaimedBytes: number;
  remainingBytes: number;
  skippedUnsafe: string[];
  errors: Array<{ path: string; error: string }>;
}

function normalizePathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

function isContainedInDir(parentDir: string, childPath: string): boolean {
  const rel = relative(normalizePathKey(parentDir), normalizePathKey(childPath));
  return Boolean(rel) && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Resolves the default isolated artifact cache directory on the execution node.
 * NEVER places cached artifacts inside the user's Git repository/worktree and
 * NEVER hardcodes POSIX `/tmp`.
 */
export function resolveDefaultArtifactCacheDir(profileRootDir?: string): string {
  if (typeof profileRootDir === "string" && profileRootDir.trim().length > 0) {
    return resolve(join(profileRootDir.trim(), "cache", "artifacts"));
  }
  return resolve(join(tmpdir(), "nous-artifact-cache"));
}

/**
 * Redacts signed download tokens and sensitive query parameters from artifact URLs
 * before emitting them into logs, error messages, or persisted text.
 */
export function redactArtifactUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username) parsed.username = "[REDACTED]";
    if (parsed.password) parsed.password = "[REDACTED]";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_URL_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return parsed.toString();
  } catch {
    return trimmed.replace(
      /([?&](?:token|sig|signature|auth|key|api[_-]?key|secret|access[_-]?token|password|passwd|credential)=)[^&\s]+/gi,
      "$1REDACTED",
    );
  }
}

/**
 * Sanitizes a single path segment (`sessionId`, `artifactId`, or filename stem)
 * against path traversal, control chars, separators, and Windows reserved device names.
 */
export function sanitizeArtifactSegment(
  raw: string | undefined,
  fallback: string,
  maxLen = 64,
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .trim()
    .replace(/[\0\r\n\t]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, Math.max(8, maxLen));

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) {
    return `_${cleaned}`;
  }
  return cleaned;
}

/**
 * Extracts a safe basename preserving a benign extension (or inferring one from `mime`)
 * while neutralizing POSIX (`../`) and Windows (`..\\`) traversal sequences.
 */
export function sanitizeArtifactFilename(
  rawFilename: string | undefined,
  mime?: string,
  fallbackStem = "file",
): string {
  const normalizedMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const inferredExt = MIME_TO_EXT[normalizedMime] ?? "";

  let leaf = "";
  if (typeof rawFilename === "string" && rawFilename.trim().length > 0) {
    const parts = rawFilename
      .replace(/[\0\r\n\t]/g, "")
      .split(/[\\/]+/)
      .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");
    leaf = parts[parts.length - 1] ?? "";
  }

  let ext = "";
  let rawStem = leaf;
  const lastDot = leaf.lastIndexOf(".");
  if (lastDot > 0 && lastDot < leaf.length - 1) {
    const candidateExt = leaf.slice(lastDot).toLowerCase();
    if (SAFE_EXTENSION_RE.test(candidateExt)) {
      ext = candidateExt;
      rawStem = leaf.slice(0, lastDot);
    }
  }
  if (!ext && inferredExt) {
    ext = inferredExt;
  }

  const maxStemLen = Math.max(8, 72 - ext.length);
  const safeStem = sanitizeArtifactSegment(rawStem, fallbackStem, maxStemLen);
  return `${safeStem}${ext}`;
}

/**
 * Builds the sanitized, path-traversal-proof target path:
 * `<cacheRoot>/<safeSessionId>/<safeArtifactId>-<safeName>`.
 */
export function buildMaterializedArtifactPath(opts: {
  cacheRoot: string;
  sessionId?: string;
  artifactId: string;
  filename?: string;
  mime?: string;
}): { sessionDir: string; filePath: string; safeFilename: string } {
  const resolvedRoot = resolve(opts.cacheRoot);
  const safeSessionId = sanitizeArtifactSegment(opts.sessionId, "default", 64);
  const safeArtifactId = sanitizeArtifactSegment(opts.artifactId, "artifact", 64);
  const safeName = sanitizeArtifactFilename(opts.filename, opts.mime, "attachment");
  const safeFilename = `${safeArtifactId}-${safeName}`;
  const sessionDir = resolve(join(resolvedRoot, safeSessionId));
  const filePath = resolve(join(sessionDir, safeFilename));

  if (!isContainedInDir(resolvedRoot, sessionDir) || !isContainedInDir(sessionDir, filePath)) {
    throw new Error("Resolved artifact cache path escaped cache root");
  }

  return { sessionDir, filePath, safeFilename };
}

async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function assertNotSymlinkIfExists(targetPath: string, label: string): void {
  if (!existsSync(targetPath)) return;
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${label} path`);
  }
}

function composeAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Artifact download timed out after ${timeoutMs}ms`));
  }, Math.max(250, timeoutMs));
  timer.unref?.();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error("Artifact download aborted"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason ?? new Error("Artifact download aborted"));
      return { signal: controller.signal, cleanup: () => undefined };
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * Downloads an artifact into an isolated node-side cache directory, verifies `artifact.sha256`
 * when provided, and returns its sanitized local path without leaking download tokens.
 */
export async function materializeArtifact(
  opts: MaterializeArtifactOptions,
): Promise<MaterializedArtifactResult> {
  const { artifact } = opts;
  const cacheRoot = resolve(
    opts.cacheRoot?.trim() || resolveDefaultArtifactCacheDir(opts.profileRootDir),
  );
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.trunc(opts.maxBytes)
      : DEFAULT_ARTIFACT_MAX_DOWNLOAD_BYTES;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_ARTIFACT_DOWNLOAD_TIMEOUT_MS;
  const expectedSha =
    typeof artifact.sha256 === "string" && artifact.sha256.trim().length > 0
      ? artifact.sha256.trim().toLowerCase()
      : undefined;

  if (artifact.byteSize > maxBytes) {
    throw new Error(
      `Artifact ${artifact.artifactId} exceeds maximum materialization size (${artifact.byteSize} > ${maxBytes} bytes)`,
    );
  }

  assertNotSymlinkIfExists(cacheRoot, "artifact cache root");
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const realCacheRoot = realpathSync(cacheRoot);

  const { sessionDir, filePath, safeFilename } = buildMaterializedArtifactPath({
    cacheRoot: realCacheRoot,
    sessionId: opts.sessionId,
    artifactId: artifact.artifactId,
    filename: artifact.filename,
    mime: artifact.mime,
  });

  assertNotSymlinkIfExists(sessionDir, "artifact cache session directory");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const realSessionDir = realpathSync(sessionDir);
  if (!isContainedInDir(realCacheRoot, realSessionDir)) {
    throw new Error("Artifact cache session directory escaped cache root");
  }

  const finalPath = resolve(join(realSessionDir, safeFilename));
  if (!isContainedInDir(realSessionDir, finalPath)) {
    throw new Error("Artifact target path escaped session cache directory");
  }

  // Fast cache-hit check: reuse existing verified regular file and refresh mtime for TTL GC.
  if (existsSync(finalPath)) {
    const existingStat = lstatSync(finalPath);
    if (existingStat.isSymbolicLink()) {
      throw new Error("Refusing symlinked cached artifact file");
    }
    if (existingStat.isFile() && existingStat.size <= maxBytes) {
      const existingSha = await computeFileSha256(finalPath);
      if (!expectedSha || existingSha === expectedSha) {
        try {
          const now = new Date();
          utimesSync(finalPath, now, now);
        } catch {
          // Best-effort LRU mtime refresh
        }
        return {
          artifactId: artifact.artifactId,
          localPath: finalPath,
          byteSize: existingStat.size,
          sha256: existingSha,
          mime: artifact.mime,
          filename: artifact.filename ?? safeFilename,
          cacheHit: true,
        };
      }
      // Corrupted or stale file with mismatched digest -> remove before re-downloading
      rmSync(finalPath, { force: true });
    }
  }

  if (!artifact.downloadUrl) {
    throw new Error(`Artifact ${artifact.artifactId} has no downloadUrl`);
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const { signal, cleanup } = composeAbortSignal(timeoutMs, opts.signal);
  const tmpPath = join(realSessionDir, `.tmp-${randomUUID()}`);

  try {
    const res = await fetchImpl(artifact.downloadUrl, { signal });
    if (!res.ok) {
      throw new Error(`Artifact download failed with HTTP ${res.status}`);
    }

    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`Artifact download exceeds maximum size (${declared} > ${maxBytes} bytes)`);
      }
    }

    const hash = createHash("sha256");
    let writtenBytes = 0;

    const writeStream = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
    const streamFinished = new Promise<void>((resolveWrite, rejectWrite) => {
      writeStream.on("finish", () => resolveWrite());
      writeStream.on("error", (err) => rejectWrite(err));
    });

    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      writtenBytes += chunk.byteLength;
      if (writtenBytes > maxBytes) {
        throw new Error(`Artifact download exceeded maximum size (${maxBytes} bytes)`);
      }
      hash.update(chunk);
      if (!writeStream.write(chunk)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          const onDrain = () => {
            writeStream.off("error", onError);
            resolveDrain();
          };
          const onError = (err: Error) => {
            writeStream.off("drain", onDrain);
            rejectDrain(err);
          };
          writeStream.once("drain", onDrain);
          writeStream.once("error", onError);
        });
      }
    };

    try {
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeChunk(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > 0) {
          await writeChunk(buf);
        }
      }
      writeStream.end();
      await streamFinished;
    } catch (err) {
      writeStream.destroy();
      await streamFinished.catch(() => undefined);
      throw err;
    }

    const actualSha = hash.digest("hex");
    if (expectedSha && actualSha !== expectedSha) {
      throw new Error(
        `Artifact SHA-256 verification failed for ${artifact.artifactId} (expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`,
      );
    }

    try {
      renameSync(tmpPath, finalPath);
    } catch (err) {
      // Handle concurrent Windows rename collision safely
      if (existsSync(finalPath)) {
        const existingSha = await computeFileSha256(finalPath).catch(() => null);
        if (existingSha === actualSha) {
          rmSync(tmpPath, { force: true });
        } else {
          rmSync(finalPath, { force: true });
          renameSync(tmpPath, finalPath);
        }
      } else {
        throw err;
      }
    }

    return {
      artifactId: artifact.artifactId,
      localPath: finalPath,
      byteSize: writtenBytes,
      sha256: actualSha,
      mime: artifact.mime,
      filename: artifact.filename ?? safeFilename,
      cacheHit: false,
    };
  } catch (err) {
    rmSync(tmpPath, { force: true });
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(redactArtifactUrl(rawMsg));
  } finally {
    cleanup();
  }
}

interface ScannedCacheFile {
  path: string;
  sessionDir: string;
  size: number;
  mtimeMs: number;
  isTemp: boolean;
}

/**
 * Bounded TTL + total-size-cap garbage collector for the node-side artifact cache.
 * - Evicts files older than `ttlMs` (default 24h) and orphaned `.tmp-*` files.
 * - Evicts oldest-mtime surviving files until total disk usage is <= `maxTotalBytes` (default 1 GiB).
 * - Never follows symlinks and never throws on filesystem errors.
 */
export function pruneArtifactCache(opts: PruneArtifactCacheOptions): PruneArtifactCacheResult {
  const result: PruneArtifactCacheResult = {
    scannedFiles: 0,
    prunedByTtl: [],
    prunedBySize: [],
    reclaimedBytes: 0,
    remainingBytes: 0,
    skippedUnsafe: [],
    errors: [],
  };

  if (!opts.cacheRoot || !opts.cacheRoot.trim()) {
    return result;
  }

  const ttlMs =
    typeof opts.ttlMs === "number" && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0
      ? opts.ttlMs
      : DEFAULT_ARTIFACT_CACHE_TTL_MS;
  const maxTotalBytes =
    typeof opts.maxTotalBytes === "number" &&
    Number.isFinite(opts.maxTotalBytes) &&
    opts.maxTotalBytes >= 0
      ? opts.maxTotalBytes
      : DEFAULT_ARTIFACT_CACHE_MAX_BYTES;
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const orphanTmpTtlMs = Math.min(ttlMs, ORPHAN_TMP_TTL_MS);

  let rootStat;
  try {
    rootStat = lstatSync(opts.cacheRoot);
  } catch {
    return result;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    result.skippedUnsafe.push(opts.cacheRoot);
    return result;
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(opts.cacheRoot);
  } catch (err) {
    result.errors.push({
      path: opts.cacheRoot,
      error: err instanceof Error ? err.message : String(err),
    });
    return result;
  }

  let topEntries: string[];
  try {
    topEntries = readdirSync(realRoot);
  } catch (err) {
    result.errors.push({
      path: realRoot,
      error: err instanceof Error ? err.message : String(err),
    });
    return result;
  }

  const survivors: ScannedCacheFile[] = [];
  const touchedSessionDirs = new Set<string>();

  const inspectFile = (filePath: string, parentDir: string, entryName: string) => {
    let st;
    try {
      st = lstatSync(filePath);
    } catch (err) {
      result.errors.push({
        path: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (st.isSymbolicLink()) {
      result.skippedUnsafe.push(filePath);
      return;
    }
    if (!st.isFile()) return;

    let realFile: string;
    try {
      realFile = realpathSync(filePath);
    } catch (err) {
      result.errors.push({
        path: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!isContainedInDir(realRoot, realFile)) {
      result.skippedUnsafe.push(filePath);
      return;
    }

    result.scannedFiles += 1;
    const isTemp = entryName.startsWith(".tmp-");
    const effectiveTtl = isTemp ? orphanTmpTtlMs : ttlMs;
    const ageMs = nowMs - st.mtimeMs;

    if (ageMs > effectiveTtl) {
      try {
        rmSync(realFile, { force: true });
        result.prunedByTtl.push(realFile);
        result.reclaimedBytes += st.size;
        if (parentDir !== realRoot) touchedSessionDirs.add(parentDir);
      } catch (err) {
        result.errors.push({
          path: realFile,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    survivors.push({
      path: realFile,
      sessionDir: parentDir,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isTemp,
    });
  };

  for (const topName of topEntries) {
    const topPath = join(realRoot, topName);
    let topStat;
    try {
      topStat = lstatSync(topPath);
    } catch (err) {
      result.errors.push({
        path: topPath,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (topStat.isSymbolicLink()) {
      result.skippedUnsafe.push(topPath);
      continue;
    }
    if (topStat.isFile()) {
      inspectFile(topPath, realRoot, topName);
      continue;
    }
    if (!topStat.isDirectory()) continue;

    let realSessionDir: string;
    try {
      realSessionDir = realpathSync(topPath);
    } catch (err) {
      result.errors.push({
        path: topPath,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isContainedInDir(realRoot, realSessionDir)) {
      result.skippedUnsafe.push(topPath);
      continue;
    }

    let childNames: string[];
    try {
      childNames = readdirSync(realSessionDir);
    } catch (err) {
      result.errors.push({
        path: realSessionDir,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (childNames.length === 0) {
      touchedSessionDirs.add(realSessionDir);
      continue;
    }

    for (const childName of childNames) {
      inspectFile(join(realSessionDir, childName), realSessionDir, childName);
    }
  }

  let totalBytes = survivors.reduce((acc, f) => acc + f.size, 0);
  if (totalBytes > maxTotalBytes) {
    // Evict oldest files first (LRU by mtime)
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of survivors) {
      if (totalBytes <= maxTotalBytes) break;
      try {
        rmSync(item.path, { force: true });
        result.prunedBySize.push(item.path);
        result.reclaimedBytes += item.size;
        totalBytes -= item.size;
        if (item.sessionDir !== realRoot) touchedSessionDirs.add(item.sessionDir);
      } catch (err) {
        result.errors.push({
          path: item.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  result.remainingBytes = Math.max(0, totalBytes);

  // Best-effort cleanup of now-empty session directories
  for (const sessionDir of touchedSessionDirs) {
    try {
      const remaining = readdirSync(sessionDir);
      if (remaining.length === 0) {
        rmdirSync(sessionDir);
      }
    } catch {
      // Ignore concurrent writes or non-empty dirs
    }
  }

  const totalPruned = result.prunedByTtl.length + result.prunedBySize.length;
  if (totalPruned > 0) {
    const log = opts.logger ?? ((msg: string) => console.info(msg));
    try {
      log(
        `[nous node] artifact-cache-gc pruned ${totalPruned} file(s) (ttl=${result.prunedByTtl.length}, size=${result.prunedBySize.length}, reclaimedBytes=${result.reclaimedBytes})`,
      );
    } catch {
      // Never let logging disrupt GC
    }
  }

  return result;
}
