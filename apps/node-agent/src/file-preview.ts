import { spawn as nodeSpawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { findBlockedSensitivePath, isSensitiveRepoFile } from "@nous/git-workspace";
import { findExecutableOnPath, sanitizeSubprocessEnv } from "@nous/node-runtimes";
import { assertPathWithinAllowedRoots, resolveCanonicalPath } from "./allowed-roots.js";

export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_RAW_PREVIEW_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_MEDIA_STREAM_BYTES = 512 * 1024 * 1024; // 512 MiB
export const MAX_FILE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB (Base64 ~2.67 MiB << 16 MiB nodeWss limit)
const BINARY_PROBE_BYTES = 8 * 1024; // 8 KiB

export type FilePreviewKind =
  | "markdown"
  | "text"
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "binary";
export type FilePreviewMode = "preview" | "raw";
export type FileExternalApp = "vscode" | "default";

export type FilePreviewErrorCode =
  | "PATH_OUTSIDE_ALLOWED_ROOTS"
  | "SENSITIVE_FILE_BLOCKED"
  | "FILE_NOT_FOUND"
  | "FILE_TOO_LARGE"
  | "NOT_A_FILE"
  | "INVALID_PATH"
  | "INVALID_RANGE";

export class FilePreviewError extends Error {
  constructor(
    public readonly code: FilePreviewErrorCode,
    message: string,
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "FilePreviewError";
  }
}

export interface FilePreviewReadParams {
  path: string;
  cwd?: string;
  allowedBaseRoots?: string[];
  mode?: FilePreviewMode;
  maxTextBytes?: number;
  maxRawBytes?: number;
}

export interface FilePreviewResult {
  /** Canonical realpath of the file on the node. */
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  mimeType: string;
  language?: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  tooLarge: boolean;
  maxBytes: number;
  streamable?: boolean;
  lineCount?: number;
  content?: string;
  rawBase64?: string;
}

export interface FileChunkReadParams {
  path: string;
  cwd?: string;
  allowedBaseRoots?: string[];
  offset: number;
  length: number;
}

export interface FileChunkReadResult {
  /** Canonical realpath of the file on the node. */
  path: string;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  mimeType: string;
  size: number;
  mtimeMs: number;
  offset: number;
  length: number;
  chunkBase64: string;
}

export interface FileOpenExternalParams {
  path: string;
  cwd?: string;
  allowedBaseRoots?: string[];
  app?: FileExternalApp;
  line?: number;
  column?: number;
}

export interface FileOpenExternalResult {
  ok: boolean;
  opened: boolean;
  path: string;
  app: FileExternalApp;
  command?: string;
  reason?: "HEADLESS_NODE" | "APP_NOT_FOUND" | "SPAWN_FAILED";
  message?: string;
}

export interface FilePreviewRuntimeOptions {
  allowedRoots: string[];
  browserProfilesDir?: string;
  profileRootDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  findExecutable?: (name: string) => string | null;
  spawnDetached?: (command: string, args: string[]) => Promise<void>;
  /** Optional override for Linux virtual Xvfb display detection (keeps unit tests deterministic). */
  isVirtualXvfbDisplay?: (display: string, env: NodeJS.ProcessEnv) => boolean;
}

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx", ".mkd"]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
};

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonc": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".scss": "text/plain; charset=utf-8",
  ".less": "text/plain; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".mts": "text/typescript; charset=utf-8",
  ".cts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
};

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".mdx": "markdown",
  ".mkd": "markdown",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".jsonl": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".rs": "rust",
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".ps1": "powershell",
  ".sql": "sql",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".graphql": "graphql",
  ".proto": "protobuf",
  ".ini": "ini",
  ".conf": "ini",
  ".diff": "diff",
  ".patch": "diff",
};

function hasGitSegment(filePath: string): boolean {
  return filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

function isAbsoluteAnyPlatform(p: string): boolean {
  return isAbsolute(p) || p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let cont = 0;
  while (i >= 0 && cont < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
    cont += 1;
  }
  if (i < 0) return buf;
  const lead = buf[i]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;
  const actualLen = buf.length - i;
  return actualLen < expectedLen ? buf.subarray(0, i) : buf;
}

function readBoundedBytes(realPath: string, byteCount: number): Buffer {
  return readBoundedChunkAtOffset(realPath, 0, byteCount);
}

function readBoundedChunkAtOffset(realPath: string, offset: number, byteCount: number): Buffer {
  if (byteCount <= 0) return Buffer.alloc(0);
  const fd = openSync(realPath, "r");
  try {
    const buf = Buffer.allocUnsafe(byteCount);
    let totalRead = 0;
    while (totalRead < byteCount) {
      const read = readSync(fd, buf, totalRead, byteCount - totalRead, offset + totalRead);
      if (read <= 0) break;
      totalRead += read;
    }
    return totalRead === byteCount ? buf : buf.subarray(0, totalRead);
  } finally {
    closeSync(fd);
  }
}

export function parseFileChunkReadParams(raw: unknown): FileChunkReadParams {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FilePreviewError("INVALID_PATH", "Invalid fs.read_chunk params: expected an object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.path !== "string" || !obj.path.trim()) {
    throw new FilePreviewError("INVALID_PATH", "path must be a non-empty string");
  }
  const cwd =
    typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  let allowedBaseRoots: string[] | undefined;
  if (obj.allowedBaseRoots !== undefined) {
    if (
      !Array.isArray(obj.allowedBaseRoots) ||
      obj.allowedBaseRoots.some((item) => typeof item !== "string")
    ) {
      throw new FilePreviewError("INVALID_PATH", "allowedBaseRoots must be an array of strings");
    }
    allowedBaseRoots = obj.allowedBaseRoots.map((s) => s.trim()).filter(Boolean);
  }
  if (
    typeof obj.offset !== "number" ||
    !Number.isSafeInteger(obj.offset) ||
    obj.offset < 0
  ) {
    throw new FilePreviewError("INVALID_RANGE", "offset must be a non-negative safe integer");
  }
  if (
    typeof obj.length !== "number" ||
    !Number.isSafeInteger(obj.length) ||
    obj.length < 0
  ) {
    throw new FilePreviewError("INVALID_RANGE", "length must be a non-negative safe integer");
  }
  const clampedLength = Math.min(obj.length, MAX_FILE_CHUNK_BYTES);
  return {
    path: obj.path.trim(),
    ...(cwd ? { cwd } : {}),
    ...(allowedBaseRoots !== undefined ? { allowedBaseRoots } : {}),
    offset: obj.offset,
    length: clampedLength,
  };
}

export function parseFilePreviewReadParams(raw: unknown): FilePreviewReadParams {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FilePreviewError("INVALID_PATH", "Invalid fs.read_preview params: expected an object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.path !== "string" || !obj.path.trim()) {
    throw new FilePreviewError("INVALID_PATH", "path must be a non-empty string");
  }
  const cwd =
    typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  let allowedBaseRoots: string[] | undefined;
  if (obj.allowedBaseRoots !== undefined) {
    if (
      !Array.isArray(obj.allowedBaseRoots) ||
      obj.allowedBaseRoots.some((item) => typeof item !== "string")
    ) {
      throw new FilePreviewError("INVALID_PATH", "allowedBaseRoots must be an array of strings");
    }
    allowedBaseRoots = obj.allowedBaseRoots.map((s) => s.trim()).filter(Boolean);
  }
  const mode: FilePreviewMode =
    obj.mode === "raw" ? "raw" : obj.mode === undefined || obj.mode === "preview"
      ? "preview"
      : (() => {
          throw new FilePreviewError("INVALID_PATH", `Unsupported preview mode: ${String(obj.mode)}`);
        })();

  const parseBoundedPositiveInt = (val: unknown, max: number): number | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      throw new FilePreviewError("INVALID_PATH", "Byte limit must be a positive number");
    }
    return Math.min(max, Math.max(1, Math.trunc(val)));
  };

  return {
    path: obj.path.trim(),
    ...(cwd ? { cwd } : {}),
    ...(allowedBaseRoots !== undefined ? { allowedBaseRoots } : {}),
    mode,
    ...(obj.maxTextBytes !== undefined
      ? { maxTextBytes: parseBoundedPositiveInt(obj.maxTextBytes, MAX_TEXT_PREVIEW_BYTES) }
      : {}),
    ...(obj.maxRawBytes !== undefined
      ? { maxRawBytes: parseBoundedPositiveInt(obj.maxRawBytes, MAX_RAW_PREVIEW_BYTES) }
      : {}),
  };
}

export function parseFileOpenExternalParams(raw: unknown): FileOpenExternalParams {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FilePreviewError("INVALID_PATH", "Invalid fs.open_external params: expected an object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.path !== "string" || !obj.path.trim()) {
    throw new FilePreviewError("INVALID_PATH", "path must be a non-empty string");
  }
  const cwd =
    typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  let allowedBaseRoots: string[] | undefined;
  if (obj.allowedBaseRoots !== undefined) {
    if (
      !Array.isArray(obj.allowedBaseRoots) ||
      obj.allowedBaseRoots.some((item) => typeof item !== "string")
    ) {
      throw new FilePreviewError("INVALID_PATH", "allowedBaseRoots must be an array of strings");
    }
    allowedBaseRoots = obj.allowedBaseRoots.map((s) => s.trim()).filter(Boolean);
  }
  const app: FileExternalApp =
    obj.app === "vscode" ? "vscode" : obj.app === undefined || obj.app === "default"
      ? "default"
      : (() => {
          throw new FilePreviewError("INVALID_PATH", `Unsupported external app: ${String(obj.app)}`);
        })();

  const parseOptLine = (val: unknown, max: number): number | undefined => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val) || val < 1) {
      throw new FilePreviewError("INVALID_PATH", "line/column must be positive integers");
    }
    return Math.min(max, Math.trunc(val));
  };

  return {
    path: obj.path.trim(),
    ...(cwd ? { cwd } : {}),
    ...(allowedBaseRoots !== undefined ? { allowedBaseRoots } : {}),
    app,
    ...(obj.line !== undefined ? { line: parseOptLine(obj.line, 10_000_000) } : {}),
    ...(obj.column !== undefined ? { column: parseOptLine(obj.column, 100_000) } : {}),
  };
}

const DISALLOWED_EXTERNAL_DEFAULT_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".hta",
  ".msi",
  ".lnk",
  ".command",
  ".app",
  ".desktop",
  ".sh",
]);

function isPathInsideDirStrict(
  targetPath: string,
  dirPath: string,
  platform: NodeJS.Platform,
): boolean {
  const useWin =
    platform === "win32" ||
    /^[a-zA-Z]:[\\/]/.test(targetPath) ||
    /^[a-zA-Z]:[\\/]/.test(dirPath);
  const pathMod = useWin ? win32 : posix;
  const cmpDir = useWin ? dirPath.toLowerCase() : dirPath;
  const cmpTarget = useWin ? targetPath.toLowerCase() : targetPath;
  const rel = pathMod.relative(cmpDir, cmpTarget);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${pathMod.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !pathMod.isAbsolute(rel) &&
      !/^[a-zA-Z]:/.test(rel))
  );
}

function findBlockedSensitivePreviewPath(
  pathToCheck: string,
  opts: {
    browserProfilesDir?: string;
    profileRootDir?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  },
): string | null {
  const blocked = findBlockedSensitivePath(pathToCheck, {
    profileRootDir: opts.profileRootDir,
    homeDir: opts.homeDir,
    platform: opts.platform,
  });
  if (blocked) {
    return blocked;
  }

  const platform = opts.platform ?? process.platform;
  const rawHome = opts.homeDir ?? homedir();
  const rawProfilesDir = opts.browserProfilesDir ?? join(rawHome, ".nous", "browser-profiles");
  const canonicalProfilesDir = resolveCanonicalPath(rawProfilesDir, { platform });
  if (isPathInsideDirStrict(pathToCheck, canonicalProfilesDir, platform)) {
    return "browserProfilesDir";
  }

  return null;
}

function enforceAllowedRootsStrict(
  candidatePath: string,
  nodeAllowedRoots: string[],
  allowedBaseRoots: string[] | undefined,
): void {
  const cleanNodeRoots = nodeAllowedRoots.map((r) => r.trim()).filter(Boolean);
  const cleanBaseRoots = allowedBaseRoots?.map((r) => r.trim()).filter(Boolean);

  // Unified semantics: empty allowedRoots (`[]`) means unrestricted full filesystem access
  // (sensitive path denylist & `isSensitiveRepoFile` still always apply).
  if (cleanNodeRoots.length > 0) {
    try {
      assertPathWithinAllowedRoots(candidatePath, cleanNodeRoots);
    } catch (err) {
      throw new FilePreviewError(
        "PATH_OUTSIDE_ALLOWED_ROOTS",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (cleanBaseRoots && cleanBaseRoots.length > 0) {
    try {
      assertPathWithinAllowedRoots(candidatePath, cleanBaseRoots);
    } catch (err) {
      throw new FilePreviewError(
        "PATH_OUTSIDE_ALLOWED_ROOTS",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

function resolveSafePreviewTarget(
  rawPath: string,
  cwd: string | undefined,
  nodeAllowedRoots: string[],
  allowedBaseRoots: string[] | undefined,
  sensitiveOpts: {
    browserProfilesDir?: string;
    profileRootDir?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): { realPath: string; size: number; mtimeMs: number } {
  const trimmedPath = rawPath.trim();
  if (!trimmedPath || trimmedPath.includes("\0")) {
    throw new FilePreviewError("INVALID_PATH", "Path must be a non-empty string without NUL bytes");
  }
  if (cwd !== undefined && cwd.includes("\0")) {
    throw new FilePreviewError("INVALID_PATH", "cwd must not contain NUL bytes");
  }
  if (/^(?:javascript|data|vbscript|http|https|mailto|blob|tel):/i.test(trimmedPath)) {
    throw new FilePreviewError("INVALID_PATH", `Disallowed URI scheme in file path: "${trimmedPath}"`);
  }

  let candidate: string;
  if (isAbsoluteAnyPlatform(trimmedPath)) {
    candidate = resolve(trimmedPath);
  } else {
    if (!cwd || !cwd.trim()) {
      throw new FilePreviewError(
        "INVALID_PATH",
        `Relative file path "${trimmedPath}" requires a session/repository working directory`,
      );
    }
    candidate = resolve(cwd.trim(), trimmedPath);
  }

  // First containment check (resolves symlinks on deepest existing ancestor)
  enforceAllowedRootsStrict(candidate, nodeAllowedRoots, allowedBaseRoots);

  // Check hardened sensitive path denylist BEFORE lstat/realpath so /proc, /sys, /dev, profileRootDir,
  // and third-party credential stores always fail with SENSITIVE_FILE_BLOCKED
  const blockedBeforeStat = findBlockedSensitivePreviewPath(candidate, sensitiveOpts);
  if (blockedBeforeStat) {
    throw new FilePreviewError(
      "SENSITIVE_FILE_BLOCKED",
      `Access to protected credential/config path "${blockedBeforeStat}" is not allowed`,
    );
  }

  // Verify entry exists and resolve canonical realpath
  try {
    lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new FilePreviewError("FILE_NOT_FOUND", `File not found: "${trimmedPath}"`);
    }
    throw new FilePreviewError(
      "INVALID_PATH",
      err instanceof Error ? err.message : `Unable to inspect path "${trimmedPath}"`,
    );
  }

  let realPath: string;
  try {
    realPath = realpathSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new FilePreviewError("FILE_NOT_FOUND", `Broken symlink or missing file: "${trimmedPath}"`);
    }
    throw new FilePreviewError(
      "INVALID_PATH",
      err instanceof Error ? err.message : `Unable to resolve path "${trimmedPath}"`,
    );
  }

  // Second containment check on exact canonical realpath (strict symlink-escape defense)
  enforceAllowedRootsStrict(realPath, nodeAllowedRoots, allowedBaseRoots);

  if (hasGitSegment(candidate) || hasGitSegment(realPath)) {
    throw new FilePreviewError(
      "SENSITIVE_FILE_BLOCKED",
      `Access to ".git" internal metadata is not allowed: "${trimmedPath}"`,
    );
  }
  const blockedDirOrCred =
    findBlockedSensitivePreviewPath(candidate, sensitiveOpts) ??
    findBlockedSensitivePreviewPath(realPath, sensitiveOpts);
  if (blockedDirOrCred) {
    throw new FilePreviewError(
      "SENSITIVE_FILE_BLOCKED",
      `Access to protected credential/config path "${blockedDirOrCred}" is not allowed`,
    );
  }
  if (
    isSensitiveRepoFile(candidate, { mode: "read" }) ||
    isSensitiveRepoFile(realPath, { mode: "read" })
  ) {
    throw new FilePreviewError(
      "SENSITIVE_FILE_BLOCKED",
      `Reading sensitive credential or database file is not allowed: "${basename(realPath)}"`,
    );
  }

  let st;
  try {
    st = statSync(realPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new FilePreviewError("FILE_NOT_FOUND", `File not found: "${trimmedPath}"`);
    }
    throw new FilePreviewError(
      "INVALID_PATH",
      err instanceof Error ? err.message : `Unable to stat file "${trimmedPath}"`,
    );
  }
  if (!st.isFile()) {
    throw new FilePreviewError("NOT_A_FILE", `Path is not a regular file: "${trimmedPath}"`);
  }

  return {
    realPath,
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

export function detectFilePreviewKind(
  filePath: string,
  probeBuf: Buffer,
): { kind: FilePreviewKind; mimeType: string; language?: string } {
  const name = basename(filePath);
  const ext = extname(name).toLowerCase();

  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return {
      kind: "markdown",
      mimeType: "text/markdown; charset=utf-8",
      language: "markdown",
    };
  }
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    return { kind: "image", mimeType: imageMime };
  }
  if (ext === ".pdf") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  const videoMime = VIDEO_MIME_BY_EXT[ext];
  if (videoMime) {
    return { kind: "video", mimeType: videoMime };
  }
  const audioMime = AUDIO_MIME_BY_EXT[ext];
  if (audioMime) {
    return { kind: "audio", mimeType: audioMime };
  }

  const probeLen = Math.min(probeBuf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i += 1) {
    if (probeBuf[i] === 0) {
      return { kind: "binary", mimeType: "application/octet-stream" };
    }
  }

  const lowerName = name.toLowerCase();
  const language =
    LANGUAGE_BY_EXT[ext] ??
    (lowerName === "dockerfile"
      ? "dockerfile"
      : lowerName === "makefile"
        ? "makefile"
        : undefined);
  const mimeType = TEXT_MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8";
  return {
    kind: "text",
    mimeType,
    ...(language ? { language } : {}),
  };
}

/**
 * Safely reads preview metadata (and bounded UTF-8 content or raw base64 payload) for any
 * regular file strictly within `allowedRoots` (with `realpathSync` symlink-escape protection).
 */
export function readFilePreview(
  rawParams: FilePreviewReadParams | unknown,
  opts: Pick<
    FilePreviewRuntimeOptions,
    "allowedRoots" | "browserProfilesDir" | "profileRootDir" | "homeDir" | "platform"
  >,
): FilePreviewResult {
  const params = parseFilePreviewReadParams(rawParams);
  const { realPath, size, mtimeMs } = resolveSafePreviewTarget(
    params.path,
    params.cwd,
    opts.allowedRoots,
    params.allowedBaseRoots,
    {
      browserProfilesDir: opts.browserProfilesDir,
      profileRootDir: opts.profileRootDir,
      homeDir: opts.homeDir,
      platform: opts.platform,
    },
  );

  const mode = params.mode ?? "preview";
  const maxTextBytes = params.maxTextBytes ?? MAX_TEXT_PREVIEW_BYTES;
  const maxRawBytes = params.maxRawBytes ?? MAX_RAW_PREVIEW_BYTES;
  const name = basename(realPath);
  const ext = extname(name).toLowerCase();

  const probeSize = Math.min(size, BINARY_PROBE_BYTES);
  const probeBuf = readBoundedBytes(realPath, probeSize);
  const detected = detectFilePreviewKind(realPath, probeBuf);

  if (mode === "raw") {
    if (size > maxRawBytes) {
      throw new FilePreviewError(
        "FILE_TOO_LARGE",
        `File "${name}" (${size} bytes) exceeds raw preview limit (${maxRawBytes} bytes)`,
      );
    }
    const rawBuf = size <= probeBuf.length ? probeBuf : readBoundedBytes(realPath, size);
    return {
      path: realPath,
      name,
      ext,
      kind: detected.kind,
      mimeType: detected.mimeType,
      ...(detected.language ? { language: detected.language } : {}),
      size,
      mtimeMs,
      truncated: false,
      tooLarge: false,
      maxBytes: maxRawBytes,
      rawBase64: rawBuf.toString("base64"),
    };
  }

  if (detected.kind === "video" || detected.kind === "audio") {
    const tooLarge = size > MAX_MEDIA_STREAM_BYTES;
    return {
      path: realPath,
      name,
      ext,
      kind: detected.kind,
      mimeType: detected.mimeType,
      size,
      mtimeMs,
      truncated: false,
      tooLarge,
      maxBytes: MAX_MEDIA_STREAM_BYTES,
      streamable: !tooLarge,
    };
  }

  if (detected.kind === "image" || detected.kind === "pdf" || detected.kind === "binary") {
    return {
      path: realPath,
      name,
      ext,
      kind: detected.kind,
      mimeType: detected.mimeType,
      size,
      mtimeMs,
      truncated: false,
      tooLarge: size > maxRawBytes,
      maxBytes: maxRawBytes,
    };
  }

  const readLen = Math.min(size, maxTextBytes);
  const textBuf = readLen <= probeBuf.length ? probeBuf.subarray(0, readLen) : readBoundedBytes(realPath, readLen);
  const truncated = size > maxTextBytes;
  const safeBuf = truncated ? trimIncompleteUtf8Tail(textBuf) : textBuf;
  const content = safeBuf.toString("utf-8");
  const lineCount = content.length === 0 ? 0 : content.replace(/\r\n/g, "\n").split("\n").length;

  return {
    path: realPath,
    name,
    ext,
    kind: detected.kind,
    mimeType: detected.mimeType,
    ...(detected.language ? { language: detected.language } : {}),
    size,
    mtimeMs,
    truncated,
    tooLarge: false,
    maxBytes: maxTextBytes,
    lineCount,
    content,
  };
}

/**
 * Safely reads a single bounded byte chunk at `offset` (hard-capped at `MAX_FILE_CHUNK_BYTES`)
 * using `openSync` + `readSync` without loading the entire file into memory.
 * Strictly enforces `resolveSafePreviewTarget` (`allowedRoots`, `realpathSync`, `.git`,
 * and sensitive file denylists) on every invocation.
 */
export function readFileChunk(
  rawParams: FileChunkReadParams | unknown,
  opts: Pick<
    FilePreviewRuntimeOptions,
    "allowedRoots" | "browserProfilesDir" | "profileRootDir" | "homeDir" | "platform"
  >,
): FileChunkReadResult {
  const params = parseFileChunkReadParams(rawParams);
  const { realPath, size, mtimeMs } = resolveSafePreviewTarget(
    params.path,
    params.cwd,
    opts.allowedRoots,
    params.allowedBaseRoots,
    {
      browserProfilesDir: opts.browserProfilesDir,
      profileRootDir: opts.profileRootDir,
      homeDir: opts.homeDir,
      platform: opts.platform,
    },
  );

  if (size === 0 ? params.offset > 0 : params.offset >= size) {
    throw new FilePreviewError(
      "INVALID_RANGE",
      `Requested offset ${params.offset} is out of bounds for file size ${size}`,
    );
  }

  const name = basename(realPath);
  const ext = extname(name).toLowerCase();
  const readLen = Math.min(params.length, MAX_FILE_CHUNK_BYTES, Math.max(0, size - params.offset));
  const chunkBuf = readBoundedChunkAtOffset(realPath, params.offset, readLen);

  const hasKnownNonBinaryExt =
    MARKDOWN_EXTENSIONS.has(ext) ||
    ext in IMAGE_MIME_BY_EXT ||
    ext === ".pdf" ||
    ext in VIDEO_MIME_BY_EXT ||
    ext in AUDIO_MIME_BY_EXT;
  const probeBuf = hasKnownNonBinaryExt
    ? Buffer.alloc(0)
    : params.offset === 0
      ? chunkBuf
      : readBoundedBytes(realPath, Math.min(size, BINARY_PROBE_BYTES));
  const detected = detectFilePreviewKind(realPath, probeBuf);

  return {
    path: realPath,
    name,
    ext,
    kind: detected.kind,
    mimeType: detected.mimeType,
    size,
    mtimeMs,
    offset: params.offset,
    length: chunkBuf.byteLength,
    chunkBase64: chunkBuf.toString("base64"),
  };
}

function defaultSpawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const child = nodeSpawn(command, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
      env: sanitizeSubprocessEnv(process.env),
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolvePromise();
    });
  });
}

function resolveVsCodeExecutable(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  findExe: (name: string) => string | null,
  exists: (p: string) => boolean,
): string | null {
  if (platform === "win32") {
    const candidates: string[] = [];
    if (env.LOCALAPPDATA) {
      candidates.push(join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
    }
    if (env.ProgramFiles) {
      candidates.push(join(env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
    }
    if (env["ProgramFiles(x86)"]) {
      candidates.push(join(env["ProgramFiles(x86)"], "Microsoft VS Code", "Code.exe"));
    }
    for (const c of candidates) {
      if (exists(c)) return c;
    }
    return findExe("Code.exe");
  }
  if (platform === "darwin") {
    const onPath = findExe("code");
    if (onPath) return onPath;
    for (const c of [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/opt/homebrew/bin/code",
      "/usr/local/bin/code",
    ]) {
      if (exists(c)) return c;
    }
    return null;
  }
  const onPath = findExe("code");
  if (onPath) return onPath;
  for (const c of ["/usr/bin/code", "/usr/local/bin/code", "/snap/bin/code"]) {
    if (exists(c)) return c;
  }
  return null;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const norm = value.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

function parseX11DisplayNumber(display: string): string | null {
  const match = /:(\d+)(?:\.\d+)?$/.exec(display.trim());
  return match?.[1] ?? null;
}

/**
 * Detects whether a Linux X11 `DISPLAY` is backed by a headless virtual `Xvfb` server
 * (either via `NOUS_CUA_XVFB` env flag or by inspecting the X server lockfile PID's `/proc/<pid>/cmdline`).
 */
export function isLinuxVirtualXvfbDisplay(
  display: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isTruthyEnvFlag(env.NOUS_CUA_XVFB)) {
    return true;
  }
  const cleanDisplay = display?.trim();
  if (!cleanDisplay || process.platform !== "linux") {
    return false;
  }
  const displayNum = parseX11DisplayNumber(cleanDisplay);
  if (!displayNum) {
    return false;
  }

  const lockFileName = `.X${displayNum}-lock`;
  const lockCandidates = [join(tmpdir(), lockFileName)];
  const x11StandardLock = join("/", "tmp", lockFileName);
  if (!lockCandidates.includes(x11StandardLock)) {
    lockCandidates.push(x11StandardLock);
  }

  for (const lockPath of lockCandidates) {
    try {
      if (!existsSync(lockPath)) continue;
      const pidText = readFileSync(lockPath, "utf-8").trim();
      const pid = Number.parseInt(pidText, 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const cmdlinePath = join("/", "proc", String(pid), "cmdline");
      const rawCmdline = readFileSync(cmdlinePath, "utf-8");
      const argv0 = rawCmdline.split("\0")[0] ?? "";
      const exeName = basename(argv0).toLowerCase();
      if (exeName === "xvfb" || exeName === "xvfb-run") {
        return true;
      }
    } catch {
      // Ignore unreadable lockfile / proc entry and continue safely
    }
  }

  return false;
}

/**
 * Controlled local-open helper for files strictly inside `allowedRoots`.
 * Launches VS Code (`--goto path:line`) or the OS default handler using `shell: false` (zero shell interpolation),
 * and degrades gracefully on headless Linux servers (including virtual Xvfb displays) with `reason: "HEADLESS_NODE"`.
 */
export async function openFileExternally(
  rawParams: FileOpenExternalParams | unknown,
  opts: FilePreviewRuntimeOptions,
): Promise<FileOpenExternalResult> {
  const params = parseFileOpenExternalParams(rawParams);
  const { realPath } = resolveSafePreviewTarget(
    params.path,
    params.cwd,
    opts.allowedRoots,
    params.allowedBaseRoots,
    {
      browserProfilesDir: opts.browserProfilesDir,
      profileRootDir: opts.profileRootDir,
      homeDir: opts.homeDir,
      platform: opts.platform,
    },
  );

  const app = params.app ?? "default";
  if (app === "default") {
    const ext = extname(realPath).toLowerCase();
    if (DISALLOWED_EXTERNAL_DEFAULT_EXTENSIONS.has(ext)) {
      throw new FilePreviewError(
        "SENSITIVE_FILE_BLOCKED",
        `Refusing to launch executable/launcher file "${basename(realPath)}" (${ext}) with OS default handler`,
      );
    }
  }
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const findExe = opts.findExecutable ?? findExecutableOnPath;
  const spawnDetached = opts.spawnDetached ?? defaultSpawnDetached;
  const checkVirtualXvfb = opts.isVirtualXvfbDisplay ?? isLinuxVirtualXvfbDisplay;

  if (platform === "linux") {
    const display = env.DISPLAY?.trim() ?? "";
    const waylandDisplay = env.WAYLAND_DISPLAY?.trim() ?? "";
    if (!display && !waylandDisplay) {
      return {
        ok: false,
        opened: false,
        path: realPath,
        app,
        reason: "HEADLESS_NODE",
        message: "该节点无图形桌面环境（headless Linux），请复制文件路径在本地打开",
      };
    }
    if (!waylandDisplay && display && checkVirtualXvfb(display, env)) {
      return {
        ok: false,
        opened: false,
        path: realPath,
        app,
        reason: "HEADLESS_NODE",
        message:
          "该节点仅运行虚拟 Xvfb 显示（headless Linux），无法展示远端桌面应用，请在本机打开副本或复制文件路径",
      };
    }
  }

  let command: string | null = null;
  let args: string[] = [];

  if (app === "vscode") {
    const codeExe = resolveVsCodeExecutable(platform, env, findExe, exists);
    if (codeExe) {
      command = codeExe;
      if (params.line) {
        const gotoTarget = params.column
          ? `${realPath}:${params.line}:${params.column}`
          : `${realPath}:${params.line}`;
        args = ["--goto", gotoTarget];
      } else {
        args = [realPath];
      }
    } else if (platform === "darwin") {
      const macOpen = exists("/usr/bin/open") ? "/usr/bin/open" : findExe("open");
      if (macOpen) {
        command = macOpen;
        args = ["-a", "Visual Studio Code", realPath];
      }
    }
    if (!command) {
      return {
        ok: false,
        opened: false,
        path: realPath,
        app,
        reason: "APP_NOT_FOUND",
        message: "未在节点上找到 VS Code（code CLI），请先安装或复制路径手动打开",
      };
    }
  } else {
    if (platform === "darwin") {
      command = exists("/usr/bin/open") ? "/usr/bin/open" : (findExe("open") ?? "open");
      args = [realPath];
    } else if (platform === "win32") {
      command = "rundll32.exe";
      args = ["url.dll,FileProtocolHandler", realPath];
    } else {
      const xdgOpen = findExe("xdg-open") ?? (exists("/usr/bin/xdg-open") ? "/usr/bin/xdg-open" : null);
      if (!xdgOpen) {
        return {
          ok: false,
          opened: false,
          path: realPath,
          app,
          reason: "APP_NOT_FOUND",
          message: "未在节点上找到 xdg-open，请复制文件路径手动打开",
        };
      }
      command = xdgOpen;
      args = [realPath];
    }
  }

  try {
    await spawnDetached(command, args);
    return {
      ok: true,
      opened: true,
      path: realPath,
      app,
      command,
    };
  } catch (err) {
    return {
      ok: false,
      opened: false,
      path: realPath,
      app,
      command,
      reason: "SPAWN_FAILED",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
