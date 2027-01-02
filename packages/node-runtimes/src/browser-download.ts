import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  createReadStream,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, extname } from "node:path";

/**
 * Maximum raw byte size of a downloaded file that may be inlined as base64 in a single
 * `browser.action` / `browser.flow_run` RPC response (2 MiB raw ~= 2.67 MiB base64, safely
 * below the 4 MiB soft ceiling and 16 MiB `/ws/node` frame cap). Larger files use chunked
 * `browser.download_read_chunk` RPC transfer.
 */
export const BROWSER_DOWNLOAD_INLINE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

/** Default chunk size (raw bytes) for Hub -> Node `browser.download_read_chunk` transfer. */
export const BROWSER_DOWNLOAD_TRANSFER_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB

/** Auto-expiration TTL for an uncollected chunked download temp file on the Node. */
export const BROWSER_DOWNLOAD_TRANSFER_TTL_MS = 5 * 60_000; // 5 minutes

export interface BrowserNodeDownloadPayload {
  /** Marker used by Hub to identify download objects inside `BrowserFlow` outputs. */
  __nousDownloadPayload?: true;
  suggestedFilename: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  localPath?: string;
  /** Present only for small files (<= 2 MiB) when materializeArtifact !== false. Stripped by Hub. */
  inlineBase64?: string;
  /** Present only for larger files (> 2 MiB) when materializeArtifact !== false. Stripped by Hub. */
  transferId?: string;
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".xml": "application/xml",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const OFFICE_ZIP_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx"]);

/**
 * Sanitizes an untrusted browser-suggested filename (e.g. from `Content-Disposition` or
 * `<a download>`), strictly preventing path traversal, NUL/control byte injection, hidden
 * dotfiles, flag-like leading hyphens, and Windows reserved device names.
 */
export function sanitizeBrowserDownloadFilename(
  raw: string | undefined,
  fallback = "download.bin",
): string {
  const cleaned = (raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) return fallback;

  // Split on both POSIX and Windows path separators and take the final safe segment
  const parts = cleaned
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== "." && p !== "..");
  let candidate = parts[parts.length - 1] ?? "";
  if (!candidate) return fallback;

  // Replace filesystem-unsafe or header-breaking characters and eliminate any `..` sequences
  candidate = candidate.replace(/[:*?"<>|;]/g, "_").replace(/\.{2,}/g, "_");
  // Strip leading dots/spaces/hyphens so filenames cannot become hidden dotfiles or CLI flags
  candidate = candidate.replace(/^[.\s_-]+/, "").replace(/[.\s]+$/, "");
  if (!candidate) return fallback;

  // Guard Windows reserved device names (e.g. CON, NUL, COM1.txt)
  const ext = extname(candidate);
  const stem = ext ? candidate.slice(0, -ext.length) : candidate;
  if (WINDOWS_RESERVED_BASENAMES.has(stem.toLowerCase())) {
    candidate = `file_${candidate}`;
  }

  // Bound length to 128 chars while preserving file extension when possible
  if (candidate.length > 128) {
    const safeExt = ext.length > 0 && ext.length <= 16 ? ext : "";
    const maxStem = Math.max(1, 128 - safeExt.length);
    candidate = candidate.slice(0, maxStem) + safeExt;
  }

  return candidate || fallback;
}

/**
 * Detects an accurate MIME type using binary magic-byte signatures first, with filename
 * extension fallback so Hub `GET /api/v1/artifacts/:id` serves videos/images inline with
 * `Range: bytes=` 206 support instead of generic `application/octet-stream`.
 */
export function detectBrowserDownloadMimeType(
  headerBytes: Buffer,
  filename?: string,
): string {
  const len = headerBytes.byteLength;
  const ext = filename ? extname(filename).toLowerCase() : "";

  // 1. Magic-byte detection for authoritative binary formats
  if (
    len >= 8 &&
    headerBytes[0] === 0x89 &&
    headerBytes[1] === 0x50 &&
    headerBytes[2] === 0x4e &&
    headerBytes[3] === 0x47 &&
    headerBytes[4] === 0x0d &&
    headerBytes[5] === 0x0a &&
    headerBytes[6] === 0x1a &&
    headerBytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (len >= 3 && headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    len >= 6 &&
    (headerBytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      headerBytes.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }

  if (
    len >= 12 &&
    headerBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    headerBytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  if (
    len >= 12 &&
    headerBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    headerBytes.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return "audio/wav";
  }

  // ISO Base Media File Format (MP4 / QuickTime / M4A)
  if (len >= 12 && headerBytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const majorBrand = headerBytes.subarray(8, 12).toString("ascii");
    if (majorBrand === "qt  ") {
      return "video/quicktime";
    }
    if (majorBrand === "M4A " || majorBrand === "M4B ") {
      return "audio/mp4";
    }
    return "video/mp4";
  }

  // EBML / WebM / Matroska
  if (
    len >= 4 &&
    headerBytes[0] === 0x1a &&
    headerBytes[1] === 0x45 &&
    headerBytes[2] === 0xdf &&
    headerBytes[3] === 0xa3
  ) {
    const probe = headerBytes.subarray(0, Math.min(len, 128)).toString("latin1").toLowerCase();
    if (probe.includes("webm") || ext === ".webm") {
      return "video/webm";
    }
    if (ext === ".mkv") {
      return "video/x-matroska";
    }
    return "video/webm";
  }

  // PDF
  if (len >= 5 && headerBytes.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }

  // ZIP / OOXML
  if (
    len >= 4 &&
    headerBytes[0] === 0x50 &&
    headerBytes[1] === 0x4b &&
    ((headerBytes[2] === 0x03 && headerBytes[3] === 0x04) ||
      (headerBytes[2] === 0x05 && headerBytes[3] === 0x06) ||
      (headerBytes[2] === 0x07 && headerBytes[3] === 0x08))
  ) {
    if (OFFICE_ZIP_EXTENSIONS.has(ext)) {
      return EXTENSION_MIME_MAP[ext]!;
    }
    return "application/zip";
  }

  // GZIP
  if (len >= 2 && headerBytes[0] === 0x1f && headerBytes[1] === 0x8b) {
    return "application/gzip";
  }

  // OGG / FLAC / MP3
  if (len >= 4 && headerBytes.subarray(0, 4).toString("ascii") === "OggS") {
    return "audio/ogg";
  }
  if (len >= 4 && headerBytes.subarray(0, 4).toString("ascii") === "fLaC") {
    return "audio/flac";
  }
  if (
    (len >= 3 && headerBytes.subarray(0, 3).toString("ascii") === "ID3") ||
    (len >= 2 &&
      headerBytes[0] === 0xff &&
      (headerBytes[1] === 0xfb || headerBytes[1] === 0xf3 || headerBytes[1] === 0xf2))
  ) {
    return "audio/mpeg";
  }

  // 2. Extension fallback (CSV, JSON, TXT, XML, HTML, etc.)
  if (ext && EXTENSION_MIME_MAP[ext]) {
    return EXTENSION_MIME_MAP[ext]!;
  }

  // 3. Lightweight text JSON heuristic when extension is absent
  if (len > 0 && !headerBytes.includes(0)) {
    const trimmed = headerBytes.toString("utf-8").trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return "application/json";
    }
  }

  return "application/octet-stream";
}

/**
 * Returns true if `name` is a browser partial/in-progress temporary download filename.
 */
export function isTemporaryDownloadFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".crdownload") ||
    lower.endsWith(".tmp") ||
    lower.endsWith(".part") ||
    lower.endsWith(".opdownload") ||
    lower.startsWith(".com.google.chrome.") ||
    lower.startsWith(".org.chromium.chromium.")
  );
}

/**
 * Reads up to `maxBytes` from the start of `filePath`, always closing the file descriptor
 * synchronously in `finally` (prevents Windows `EBUSY` handle leaks).
 */
export function readFileHeaderBytes(filePath: string, maxBytes = 512): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.max(1, maxBytes));
    const bytesRead = readSync(fd, buf, 0, buf.byteLength, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/**
 * Streams `filePath` to compute its exact SHA-256 digest and byte size without buffering
 * large 50 MiB files into a single heap Buffer.
 */
export async function computeFileSha256AndSize(
  filePath: string,
): Promise<{ sha256: string; byteSize: number }> {
  const st = statSync(filePath);
  const hash = createHash("sha256");
  let streamedBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      streamedBytes += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", (err) => reject(err));
    stream.on("end", () => resolve());
  });

  return {
    sha256: hash.digest("hex"),
    byteSize: Math.max(st.size, streamedBytes),
  };
}

/**
 * Removes a file or directory best-effort with retry backoff so transient Windows AV/indexer
 * locks do not cause `EBUSY` teardown failures.
 */
export function removePathBestEffort(targetPath: string | undefined): void {
  if (!targetPath) return;
  try {
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Copies `srcPath` to a validated `destPath`, ensuring parent directory exists first.
 */
export function copyDownloadToValidatedPath(srcPath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(srcPath, destPath);
}
