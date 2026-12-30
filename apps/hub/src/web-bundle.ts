import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";

export const WEB_BUNDLE_MAX_FILES = 512;
export const WEB_BUNDLE_MAX_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB

export const WEB_BUNDLE_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

export interface WebBundleFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface WebBundleManifestAvailable {
  available: true;
  bundleId: string;
  shortId: string;
  hubVersion: string;
  fileCount: number;
  totalBytes: number;
  builtAt: string;
  files: WebBundleFileEntry[];
}

export interface WebBundleManifestUnavailable {
  available: false;
}

export type WebBundleManifestResponse = WebBundleManifestAvailable | WebBundleManifestUnavailable;

export type WebBundleFileResult =
  | {
      ok: true;
      path: string;
      bytes: Buffer;
      sha256: string;
      size: number;
      mimeType: string;
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
      message: string;
    };

export class WebBundleLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebBundleLimitError";
  }
}

export function inferWebBundleMimeType(filePath: string): string {
  return WEB_BUNDLE_MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function compareAsciiPath(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPathInsideRoot(candidate: string, realRoot: string): boolean {
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (process.platform === "win32") {
    const lcCandidate = candidate.toLowerCase();
    const lcPrefix = rootPrefix.toLowerCase();
    return lcCandidate.startsWith(lcPrefix);
  }
  return candidate.startsWith(rootPrefix);
}

/**
 * Validates a relative POSIX asset path inside `webDistDir`.
 * Rejects NUL bytes, backslashes, absolute/drive paths, empty/dot/dot-dot segments,
 * hidden segments (starting with `.`), control characters, and overly long paths.
 */
export function validateWebBundleRelPath(
  rawPath: string | undefined | null,
): { ok: true; relPath: string } | { ok: false; message: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, message: "Missing required query parameter 'path'" };
  }
  if (rawPath.length === 0 || rawPath.length > 1024) {
    return { ok: false, message: "Web bundle file path must be between 1 and 1024 characters" };
  }
  if (rawPath.includes("\0") || /[\x00-\x1f\x7f]/.test(rawPath)) {
    return { ok: false, message: "Web bundle file path contains disallowed control or NUL characters" };
  }
  if (rawPath.includes("\\")) {
    return { ok: false, message: "Web bundle file path must use POSIX '/' separators" };
  }
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    return { ok: false, message: "Web bundle file path must be relative" };
  }
  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      return { ok: false, message: "Web bundle file path must not contain empty segments" };
    }
    if (seg === "." || seg === "..") {
      return { ok: false, message: "Web bundle file path must not contain '.' or '..' traversal segments" };
    }
    if (seg.startsWith(".")) {
      return { ok: false, message: "Hidden files and directories are not exposed by web bundle" };
    }
  }
  return { ok: true, relPath: segments.join("/") };
}

/**
 * Computes the canonical 64-hex SHA-256 `bundleId` over sorted `path:sha256:size` lines
 * joined by `\n`. Must match the Rust verifier in `apps/desktop-tauri/src-tauri/src/web_bundle.rs`.
 */
export function computeCanonicalBundleId(files: ReadonlyArray<WebBundleFileEntry>): string {
  const sorted = [...files].sort((a, b) => compareAsciiPath(a.path, b.path));
  const canonical = sorted.map((f) => `${f.path}:${f.sha256}:${f.size}`).join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

interface ScannedFileMeta {
  relPath: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
}

interface CachedManifest {
  fingerprint: string;
  manifest: WebBundleManifestAvailable;
}

export class WebBundleRegistry {
  private readonly webDistDir?: string;
  private readonly hubVersion: string;
  private readonly maxFiles: number;
  private readonly maxTotalBytes: number;
  private cache: CachedManifest | null = null;

  constructor(opts: {
    webDistDir?: string;
    hubVersion: string;
    maxFiles?: number;
    maxTotalBytes?: number;
  }) {
    this.webDistDir = opts.webDistDir ? resolve(opts.webDistDir) : undefined;
    this.hubVersion = opts.hubVersion;
    this.maxFiles = opts.maxFiles ?? WEB_BUNDLE_MAX_FILES;
    this.maxTotalBytes = opts.maxTotalBytes ?? WEB_BUNDLE_MAX_TOTAL_BYTES;
  }

  /**
   * Clears any cached manifest snapshot and re-scans `webDistDir` from disk immediately.
   */
  public refreshManifest(): WebBundleManifestResponse {
    this.cache = null;
    return this.getManifest();
  }

  public getManifest(): WebBundleManifestResponse {
    if (!this.webDistDir || !existsSync(this.webDistDir)) {
      this.cache = null;
      return { available: false };
    }

    let realRoot: string;
    try {
      realRoot = realpathSync(this.webDistDir);
      if (!statSync(realRoot).isDirectory()) {
        this.cache = null;
        return { available: false };
      }
    } catch {
      this.cache = null;
      return { available: false };
    }

    const scanned: ScannedFileMeta[] = [];
    let runningBytes = 0;

    const walk = (absDir: string, relPrefix: string): void => {
      const entries = readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        if (!name || name.startsWith(".")) {
          continue;
        }
        const fullPath = join(absDir, name);
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;

        let lst;
        try {
          lst = lstatSync(fullPath);
        } catch {
          continue;
        }

        if (lst.isSymbolicLink()) {
          // Reject escaping symlinks and symlinked directories (prevents escape & cycles).
          let realTarget: string;
          try {
            realTarget = realpathSync(fullPath);
          } catch {
            continue;
          }
          if (!isPathInsideRoot(realTarget, realRoot)) {
            continue;
          }
          let targetStat;
          try {
            targetStat = statSync(realTarget);
          } catch {
            continue;
          }
          if (!targetStat.isFile()) {
            continue;
          }
          runningBytes += targetStat.size;
          if (scanned.length + 1 > this.maxFiles) {
            throw new WebBundleLimitError(
              `Web bundle exceeds maximum file count (${this.maxFiles})`,
            );
          }
          if (runningBytes > this.maxTotalBytes) {
            throw new WebBundleLimitError(
              `Web bundle exceeds maximum total size (${this.maxTotalBytes} bytes)`,
            );
          }
          scanned.push({
            relPath,
            fullPath: realTarget,
            size: targetStat.size,
            mtimeMs: targetStat.mtimeMs,
          });
          continue;
        }

        if (lst.isDirectory()) {
          walk(fullPath, relPath);
          continue;
        }

        if (!lst.isFile()) {
          continue;
        }

        runningBytes += lst.size;
        if (scanned.length + 1 > this.maxFiles) {
          throw new WebBundleLimitError(
            `Web bundle exceeds maximum file count (${this.maxFiles})`,
          );
        }
        if (runningBytes > this.maxTotalBytes) {
          throw new WebBundleLimitError(
            `Web bundle exceeds maximum total size (${this.maxTotalBytes} bytes)`,
          );
        }
        scanned.push({
          relPath,
          fullPath,
          size: lst.size,
          mtimeMs: lst.mtimeMs,
        });
      }
    };

    walk(realRoot, "");

    scanned.sort((a, b) => compareAsciiPath(a.relPath, b.relPath));

    if (!scanned.some((entry) => entry.relPath === "index.html")) {
      this.cache = null;
      return { available: false };
    }

    const fingerprint =
      `${realRoot}\n` +
      scanned.map((e) => `${e.relPath}\0${e.size}\0${Math.trunc(e.mtimeMs * 1000)}`).join("\n");

    if (this.cache && this.cache.fingerprint === fingerprint) {
      return this.cache.manifest;
    }

    const files: WebBundleFileEntry[] = [];
    let totalBytes = 0;
    let maxMtimeMs = 0;

    for (const item of scanned) {
      const buf = readFileSync(item.fullPath);
      totalBytes += buf.byteLength;
      if (totalBytes > this.maxTotalBytes) {
        throw new WebBundleLimitError(
          `Web bundle exceeds maximum total size (${this.maxTotalBytes} bytes)`,
        );
      }
      if (item.mtimeMs > maxMtimeMs) {
        maxMtimeMs = item.mtimeMs;
      }
      const sha256 = createHash("sha256").update(buf).digest("hex");
      files.push({
        path: item.relPath,
        sha256,
        size: buf.byteLength,
      });
    }

    const bundleId = computeCanonicalBundleId(files);
    const manifest: WebBundleManifestAvailable = {
      available: true,
      bundleId,
      shortId: bundleId.slice(0, 12),
      hubVersion: this.hubVersion,
      fileCount: files.length,
      totalBytes,
      builtAt: new Date(maxMtimeMs > 0 ? maxMtimeMs : Date.now()).toISOString(),
      files,
    };

    this.cache = { fingerprint, manifest };
    return manifest;
  }

  public readFile(rawPath: string | undefined | null): WebBundleFileResult {
    const validated = validateWebBundleRelPath(rawPath);
    if (!validated.ok) {
      return {
        ok: false,
        status: 400,
        error: "INVALID_PATH",
        message: validated.message,
      };
    }

    if (!this.webDistDir || !existsSync(this.webDistDir)) {
      return {
        ok: false,
        status: 404,
        error: "WEB_BUNDLE_UNAVAILABLE",
        message: "Web bundle is not enabled on this Hub",
      };
    }

    let realRoot: string;
    try {
      realRoot = realpathSync(this.webDistDir);
    } catch {
      return {
        ok: false,
        status: 404,
        error: "WEB_BUNDLE_UNAVAILABLE",
        message: "Web bundle directory is unavailable",
      };
    }

    const segments = validated.relPath.split("/");
    let curPath = realRoot;
    for (const seg of segments) {
      curPath = join(curPath, seg);
      if (!isPathInsideRoot(curPath, realRoot)) {
        return {
          ok: false,
          status: 400,
          error: "PATH_OUTSIDE_ROOT",
          message: "Resolved path escapes webDistDir",
        };
      }
      let lst;
      try {
        lst = lstatSync(curPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return {
            ok: false,
            status: 404,
            error: "FILE_NOT_FOUND",
            message: `Web bundle file not found: ${validated.relPath}`,
          };
        }
        return {
          ok: false,
          status: 400,
          error: "INVALID_PATH",
          message: "Unable to inspect requested web bundle path",
        };
      }

      if (lst.isSymbolicLink()) {
        // Check symlink target (even if dangling!) so escaping symlinks always return 400.
        try {
          const rawTarget = readlinkSync(curPath);
          const resolvedLink = resolve(dirname(curPath), rawTarget);
          if (!isPathInsideRoot(resolvedLink, realRoot)) {
            return {
              ok: false,
              status: 400,
              error: "SYMLINK_ESCAPE",
              message: "Symlink target escapes webDistDir",
            };
          }
        } catch {
          return {
            ok: false,
            status: 400,
            error: "SYMLINK_ESCAPE",
            message: "Unable to verify symlink target",
          };
        }
        try {
          const realTarget = realpathSync(curPath);
          if (!isPathInsideRoot(realTarget, realRoot)) {
            return {
              ok: false,
              status: 400,
              error: "SYMLINK_ESCAPE",
              message: "Symlink target escapes webDistDir",
            };
          }
        } catch {
          return {
            ok: false,
            status: 404,
            error: "FILE_NOT_FOUND",
            message: `Web bundle file not found: ${validated.relPath}`,
          };
        }
      }
    }

    let realCandidate: string;
    try {
      realCandidate = realpathSync(curPath);
    } catch {
      return {
        ok: false,
        status: 404,
        error: "FILE_NOT_FOUND",
        message: `Web bundle file not found: ${validated.relPath}`,
      };
    }

    if (!isPathInsideRoot(realCandidate, realRoot)) {
      return {
        ok: false,
        status: 400,
        error: "PATH_OUTSIDE_ROOT",
        message: "Resolved file escapes webDistDir",
      };
    }

    let st;
    try {
      st = statSync(realCandidate);
    } catch {
      return {
        ok: false,
        status: 404,
        error: "FILE_NOT_FOUND",
        message: `Web bundle file not found: ${validated.relPath}`,
      };
    }

    if (!st.isFile()) {
      return {
        ok: false,
        status: 404,
        error: "FILE_NOT_FOUND",
        message: `Web bundle path is not a regular file: ${validated.relPath}`,
      };
    }

    if (st.size > this.maxTotalBytes) {
      return {
        ok: false,
        status: 400,
        error: "FILE_TOO_LARGE",
        message: `Web bundle file exceeds maximum allowed size (${this.maxTotalBytes} bytes)`,
      };
    }

    const bytes = readFileSync(realCandidate);
    if (bytes.byteLength > this.maxTotalBytes) {
      return {
        ok: false,
        status: 400,
        error: "FILE_TOO_LARGE",
        message: `Web bundle file exceeds maximum allowed size (${this.maxTotalBytes} bytes)`,
      };
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      ok: true,
      path: validated.relPath,
      bytes,
      sha256,
      size: bytes.byteLength,
      mimeType: inferWebBundleMimeType(validated.relPath),
    };
  }
}
