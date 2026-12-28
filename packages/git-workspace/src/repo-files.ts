import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const DEFAULT_MAX_DIR_ENTRIES = 500;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024; // 256 KiB
const BINARY_PROBE_BYTES = 8 * 1024; // 8 KiB

export interface RepoDirEntry {
  name: string;
  /** POSIX-normalized path relative to repoRoot (e.g. `"src/index.ts"`). */
  path: string;
  kind: "dir" | "file";
  /** Byte size for files (omitted for directories). */
  size?: number;
}

export interface RepoDirListing {
  /** POSIX-normalized relative path of the listed directory (`""` for repo root). */
  relPath: string;
  entries: RepoDirEntry[];
  truncated: boolean;
}

export interface ListRepoDirectoryOptions {
  /** Maximum entries returned before setting `truncated = true` (default `500`). */
  maxEntries?: number;
  /** Entry names to skip in the directory listing (default `[".git", "node_modules"]`). Note: `.git` is always skipped. */
  skipNames?: string[];
  /** Include `node_modules` when `skipNames` is not explicitly specified (default `false`). */
  includeNodeModules?: boolean;
  /**
   * Optional list of allowed base root directories. When provided, the canonical `realpathSync(repoRoot)`
   * MUST equal or lie strictly inside at least one resolved base root (blocking symlink escapes out of
   * registered project/worktree directories even when node `allowedRoots` is empty).
   */
  allowedBaseRoots?: string[];
}

export interface RepoFileContent {
  /** POSIX-normalized path relative to repoRoot. */
  path: string;
  /** Total file size in bytes on disk. */
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string;
}

export interface ReadRepoFileOptions {
  /** Maximum UTF-8 bytes returned before truncating (default `256 * 1024`, i.e. 256 KiB). */
  maxBytes?: number;
  /**
   * Optional list of allowed base root directories. When provided, the canonical `realpathSync(repoRoot)`
   * MUST equal or lie strictly inside at least one resolved base root.
   */
  allowedBaseRoots?: string[];
}

export class RepoFileError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RepoFileError";
  }
}

const ALLOWED_ENV_TEMPLATE_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SENSITIVE_EXACT_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  "credentials",
  "credentials.env",
  // Chrome / Chromium profile credential & history databases
  "cookies",
  "cookies-journal",
  "login data",
  "login data-journal",
  "local state",
  "web data",
  "web data-journal",
  "history",
  "history-journal",
]);

const SENSITIVE_EXTENSIONS = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".sqlite",
  ".sqlite3",
  ".sqlite-wal",
  ".sqlite-shm",
  ".sqlite-journal",
  ".sqlite3-wal",
  ".sqlite3-shm",
  ".sqlite3-journal",
  ".db",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".kdbx",
] as const;

const SENSITIVE_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "credentials."] as const;

const SENSITIVE_PATH_SUFFIXES: ReadonlyArray<readonly string[]> = [[".docker", "config.json"]];

/**
 * Checks whether the file path (case-insensitive, path-separator-agnostic) matches a high-risk
 * credential, browser profile database, keystore, or SQLite secret file that must be blocked from
 * arbitrary repository reads and browser file uploads by default.
 */
export function isSensitiveRepoFile(filePath: string): boolean {
  const segments = filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => seg.toLowerCase());
  const name = segments[segments.length - 1] ?? "";
  if (!name) return false;
  if (ALLOWED_ENV_TEMPLATE_NAMES.has(name)) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(name)) return true;
  if (name.startsWith(".env.")) return true;
  if (SENSITIVE_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
  if (SENSITIVE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  for (const suffix of SENSITIVE_PATH_SUFFIXES) {
    if (segments.length >= suffix.length) {
      let matched = true;
      const offset = segments.length - suffix.length;
      for (let i = 0; i < suffix.length; i++) {
        if (segments[offset + i] !== suffix[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

function safeLstat(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function isPathStrictlyInside(realRoot: string, candidatePath: string): boolean {
  const rel = relative(realRoot, candidatePath);
  return rel !== "" && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}

function isPathEqualOrInside(realBase: string, candidateReal: string): boolean {
  const cmpBase = process.platform === "win32" ? realBase.toLowerCase() : realBase;
  const cmpCand = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  const rel = relative(cmpBase, cmpCand);
  return (
    rel === "" ||
    rel === "." ||
    (!rel.startsWith("..") && !isAbsolute(rel) && !/^[a-zA-Z]:/.test(rel))
  );
}

function assertRealRootWithinAllowedBaseRoots(
  repoRoot: string,
  realRoot: string,
  allowedBaseRoots: string[],
): void {
  for (const rawBase of allowedBaseRoots) {
    if (typeof rawBase !== "string" || !rawBase.trim() || rawBase.includes("\0")) {
      continue;
    }
    const absBase = resolve(rawBase);
    let realBase: string;
    try {
      realBase = realpathSync(absBase);
    } catch {
      continue;
    }
    const baseStat = safeLstat(realBase);
    if (!baseStat || !baseStat.isDirectory()) {
      continue;
    }
    if (isPathEqualOrInside(realBase, realRoot)) {
      return;
    }
  }
  throw new RepoFileError(
    "PATH_OUTSIDE_ALLOWED_ROOTS",
    `PATH_OUTSIDE_ALLOWED_ROOTS: Repository root "${repoRoot}" resolves outside allowed base roots`,
  );
}

function hasGitSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

function isGitMetadataTarget(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return false;
  return hasGitSegment(rel);
}

function resolveRealRepoRoot(repoRoot: string, allowedBaseRoots?: string[]): string {
  if (typeof repoRoot !== "string" || !repoRoot.trim() || repoRoot.includes("\0")) {
    throw new RepoFileError("INVALID_PATH", "Invalid repoRoot: must be a non-empty path without NUL bytes");
  }
  const absRoot = resolve(repoRoot);
  if (hasGitSegment(absRoot)) {
    throw new RepoFileError(
      "INVALID_PATH",
      `Access to ".git" metadata is not allowed as repository root: "${repoRoot}"`,
    );
  }
  const rootStat = safeLstat(absRoot);
  if (!rootStat) {
    throw new Error(`Repository root not found: "${repoRoot}"`);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    throw new Error(`Repository root cannot be resolved: "${repoRoot}"`);
  }
  if (hasGitSegment(realRoot)) {
    throw new RepoFileError(
      "INVALID_PATH",
      `Access to ".git" metadata is not allowed as repository root: "${repoRoot}"`,
    );
  }
  const realRootStat = safeLstat(realRoot);
  if (!realRootStat || !realRootStat.isDirectory()) {
    throw new Error(`Repository root is not a directory: "${repoRoot}"`);
  }
  if (allowedBaseRoots !== undefined) {
    assertRealRootWithinAllowedBaseRoots(repoRoot, realRoot, allowedBaseRoots);
  }
  return realRoot;
}

function normalizeRelativeRepoPath(
  rawRelPath: string | undefined,
  allowEmpty: boolean,
): { normalizedRel: string; segments: string[] } {
  if (rawRelPath === undefined) {
    if (allowEmpty) return { normalizedRel: "", segments: [] };
    throw new Error("Invalid relative path: must not be empty");
  }
  if (typeof rawRelPath !== "string" || rawRelPath.includes("\0")) {
    throw new Error("Invalid relative path: must be a string without NUL bytes");
  }
  const trimmed = rawRelPath.trim();
  if (trimmed === "" || trimmed === ".") {
    if (allowEmpty) return { normalizedRel: "", segments: [] };
    throw new Error(`Invalid relative path "${rawRelPath}": must reference a file`);
  }
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Invalid relative path "${rawRelPath}": absolute paths are not allowed`);
  }

  let posix = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  while (posix.startsWith("./")) {
    posix = posix.slice(2);
  }
  if (posix === "" || posix === ".") {
    if (allowEmpty) return { normalizedRel: "", segments: [] };
    throw new Error(`Invalid relative path "${rawRelPath}": must reference a file`);
  }

  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Invalid relative path "${rawRelPath}": path traversal or empty segment is not allowed`);
    }
    if (seg.toLowerCase() === ".git") {
      throw new Error(`Access to ".git" metadata is not allowed: "${rawRelPath}"`);
    }
  }

  return { normalizedRel: segments.join("/"), segments };
}

function resolveContainedRepoTarget(
  repoRoot: string,
  rawRelPath: string | undefined,
  allowEmpty: boolean,
  allowedBaseRoots?: string[],
): { realRoot: string; normalizedRel: string; realTarget: string; targetStat: Stats } {
  const realRoot = resolveRealRepoRoot(repoRoot, allowedBaseRoots);
  const { normalizedRel, segments } = normalizeRelativeRepoPath(rawRelPath, allowEmpty);

  if (segments.length === 0) {
    const rootStat = safeLstat(realRoot);
    if (!rootStat || !rootStat.isDirectory()) {
      throw new Error(`Repository root is not a directory: "${repoRoot}"`);
    }
    return { realRoot, normalizedRel: "", realTarget: realRoot, targetStat: rootStat };
  }

  let cursor = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = safeLstat(cursor);
    if (st === null) {
      throw new Error(`Path not found: "${normalizedRel}"`);
    }
    if (st.isSymbolicLink()) {
      let realSeg: string;
      try {
        realSeg = realpathSync(cursor);
      } catch {
        throw new Error(`Broken or unreadable symbolic link: "${normalizedRel}"`);
      }
      if (!isPathStrictlyInside(realRoot, realSeg) || isGitMetadataTarget(realRoot, realSeg)) {
        throw new Error(`Path "${normalizedRel}" escapes repository root via symbolic link`);
      }
    }
  }

  const candidateAbs = resolve(realRoot, ...segments);
  if (!isPathStrictlyInside(realRoot, candidateAbs)) {
    throw new Error(`Path "${normalizedRel}" escapes repository root`);
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidateAbs);
  } catch {
    throw new Error(`Path "${normalizedRel}" cannot be resolved`);
  }
  if (!isPathStrictlyInside(realRoot, realTarget) || isGitMetadataTarget(realRoot, realTarget)) {
    throw new Error(`Path "${normalizedRel}" escapes repository root`);
  }

  const targetStat = safeLstat(realTarget);
  if (!targetStat) {
    throw new Error(`Path not found: "${normalizedRel}"`);
  }
  return { realRoot, normalizedRel, realTarget, targetStat };
}

function compareEntryNames(a: RepoDirEntry, b: RepoDirEntry): number {
  if (a.kind !== b.kind) {
    return a.kind === "dir" ? -1 : 1;
  }
  return a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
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

/**
 * Safely lists immediate entries of a directory inside `repoRoot` (sorted: directories first,
 * then files, alphabetical). Skips `.git` (always) and `node_modules` by default, omits
 * escaping/dangling symlinks, and enforces strict `safeLstat` + `realpathSync` containment.
 */
export function listRepoDirectory(
  repoRoot: string,
  relPath?: string,
  opts?: ListRepoDirectoryOptions,
): RepoDirListing {
  const { realRoot, normalizedRel, realTarget, targetStat } = resolveContainedRepoTarget(
    repoRoot,
    relPath,
    true,
    opts?.allowedBaseRoots,
  );
  if (!targetStat.isDirectory()) {
    throw new Error(`Path "${normalizedRel || "."}" is not a directory`);
  }

  const maxEntries = Math.max(1, Math.min(5000, Math.trunc(opts?.maxEntries ?? DEFAULT_MAX_DIR_ENTRIES)));
  const skipNames = new Set<string>(
    opts?.skipNames !== undefined
      ? opts.skipNames
      : opts?.includeNodeModules
        ? [".git"]
        : [".git", "node_modules"],
  );

  const dirents = readdirSync(realTarget, { withFileTypes: true });
  const collected: RepoDirEntry[] = [];

  for (const ent of dirents) {
    if (ent.name.toLowerCase() === ".git" || skipNames.has(ent.name)) {
      continue;
    }

    const childAbs = join(realTarget, ent.name);
    let st: Stats | null;
    try {
      st = safeLstat(childAbs);
    } catch {
      continue;
    }
    if (!st) continue;

    const childRel = normalizedRel ? `${normalizedRel}/${ent.name}` : ent.name;

    if (st.isSymbolicLink()) {
      let realChild: string;
      try {
        realChild = realpathSync(childAbs);
      } catch {
        continue; // Dangling or unreadable symlink — skip safely
      }
      if (!isPathStrictlyInside(realRoot, realChild) || isGitMetadataTarget(realRoot, realChild)) {
        continue; // Escapes repo root or targets .git — skip safely
      }
      let resolvedStat: Stats | null;
      try {
        resolvedStat = safeLstat(realChild);
      } catch {
        continue;
      }
      if (!resolvedStat) continue;
      if (resolvedStat.isDirectory()) {
        collected.push({ name: ent.name, path: childRel, kind: "dir" });
      } else if (resolvedStat.isFile()) {
        collected.push({ name: ent.name, path: childRel, kind: "file", size: resolvedStat.size });
      }
      continue;
    }

    if (st.isDirectory()) {
      collected.push({ name: ent.name, path: childRel, kind: "dir" });
    } else if (st.isFile()) {
      collected.push({ name: ent.name, path: childRel, kind: "file", size: st.size });
    }
  }

  collected.sort(compareEntryNames);
  const truncated = collected.length > maxEntries;
  const entries = truncated ? collected.slice(0, maxEntries) : collected;

  return {
    relPath: normalizedRel,
    entries,
    truncated,
  };
}

/**
 * Safely reads a read-only file inside `repoRoot` with strict `safeLstat` + `realpathSync`
 * containment, `.git` blocking, bounded memory reads, binary detection (NUL byte in first 8 KiB),
 * and UTF-8 safe truncation at `maxBytes` (default 256 KiB).
 */
export function readRepoFile(
  repoRoot: string,
  relPath: string,
  opts?: ReadRepoFileOptions,
): RepoFileContent {
  const { normalizedRel, realTarget, targetStat } = resolveContainedRepoTarget(
    repoRoot,
    relPath,
    false,
    opts?.allowedBaseRoots,
  );
  if (isSensitiveRepoFile(normalizedRel) || isSensitiveRepoFile(realTarget)) {
    throw new RepoFileError(
      "SENSITIVE_FILE_BLOCKED",
      `SENSITIVE_FILE_BLOCKED: Reading sensitive credential file "${normalizedRel}" is not allowed`,
    );
  }
  if (!targetStat.isFile()) {
    throw new Error(`Path "${normalizedRel}" is not a regular file`);
  }

  const maxBytes = Math.max(1, Math.trunc(opts?.maxBytes ?? DEFAULT_MAX_FILE_BYTES));
  const totalSize = targetStat.size;
  const bytesToRead = Math.min(totalSize, Math.max(maxBytes, BINARY_PROBE_BYTES));

  const fd = openSync(realTarget, "r");
  let actualBuf: Buffer;
  try {
    if (bytesToRead === 0) {
      actualBuf = Buffer.alloc(0);
    } else {
      const buf = Buffer.allocUnsafe(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const bytesRead = readSync(fd, buf, offset, bytesToRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      actualBuf = offset === bytesToRead ? buf : buf.subarray(0, offset);
    }
  } finally {
    closeSync(fd);
  }

  const probeLen = Math.min(actualBuf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (actualBuf[i] === 0) {
      return {
        path: normalizedRel,
        size: totalSize,
        binary: true,
        truncated: false,
        content: "",
      };
    }
  }

  const truncated = totalSize > maxBytes;
  const rawContentBuf = truncated
    ? trimIncompleteUtf8Tail(actualBuf.subarray(0, Math.min(actualBuf.length, maxBytes)))
    : actualBuf;

  return {
    path: normalizedRel,
    size: totalSize,
    binary: false,
    truncated,
    content: rawContentBuf.toString("utf-8"),
  };
}
