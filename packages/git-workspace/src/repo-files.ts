import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, win32 } from "node:path";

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
  /**
   * Optional list of additional directories within which symlinks inside `repoRoot` are permitted
   * to resolve. When omitted or empty, symlinks must remain strictly inside `repoRoot`.
   */
  symlinkAllowedRoots?: string[];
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
  /**
   * Optional list of additional directories within which symlinks inside `repoRoot` are permitted
   * to resolve. When omitted or empty, symlinks must remain strictly inside `repoRoot`.
   */
  symlinkAllowedRoots?: string[];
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

export type SensitiveRepoFileMode = "read" | "upload";

export interface IsSensitiveRepoFileOptions {
  /**
   * Context for sensitivity classification:
   * - `"read"` (default): local owner repo-read / file-preview. Allows non-secret `.env.*`
   *   templates/dev files and only blocks browser profile DB basenames inside browser data dirs.
   * - `"upload"`: outbound agent browser file uploads. Maximally conservative — blocks browser
   *   profile DB basenames unconditionally and only permits `.env.{example,sample,template}`.
   */
  mode?: SensitiveRepoFileMode;
}

const ALLOWED_ENV_UPLOAD_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const ALLOWED_ENV_READ_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.development",
  ".env.dev",
  ".env.test",
  ".env.testing",
  ".env.schema",
  ".env.defaults",
]);

const SENSITIVE_EXACT_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  "credentials",
  "credentials.env",
]);

const BROWSER_PROFILE_DB_BASENAMES = new Set([
  // Chrome / Chromium / Firefox / Safari profile credential & cookie databases
  "cookies",
  "cookies-journal",
  "cookies.sqlite",
  "cookies.sqlite-wal",
  "cookies.sqlite-shm",
  "login data",
  "login data-journal",
  "local state",
  "web data",
  "web data-journal",
  "history",
  "history-journal",
  "key4.db",
  "key3.db",
  "cert9.db",
  "logins.json",
  "cookies.binarycookies",
]);

const BROWSER_PROFILE_DIR_INDICATORS = new Set([
  "browser-profiles",
  "chrome",
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-beta",
  "google-chrome-unstable",
  "microsoft edge",
  "microsoft-edge",
  "edge",
  "brave",
  "brave-browser",
  "bravesoftware",
  "vivaldi",
  "opera",
  "arc",
  "firefox",
  "mozilla",
  "safari",
  "webkit",
  "user data",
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
  ".db3",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".db3-wal",
  ".db3-shm",
  ".db3-journal",
  ".kdbx",
] as const;

const SENSITIVE_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "credentials."] as const;

const SENSITIVE_PATH_SUFFIXES: ReadonlyArray<readonly string[]> = [[".docker", "config.json"]];

const FORBIDDEN_CREDENTIAL_DIR_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
]);

const FORBIDDEN_CREDENTIAL_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
]);

const NOUS_FORBIDDEN_SUBDIRS = new Set([
  "secrets",
  "keys",
  "data",
  "browser-profiles",
]);

const NOUS_FORBIDDEN_FILENAMES = new Set([
  "profile.json",
  "auth.json",
  "oauth_creds.json",
  ".credentials.json",
  "credentials.json",
  "token.json",
  "tokens.json",
]);

const NOUS_SENSITIVE_DB_RE =
  /\.(?:sqlite\d*|db\d*)(?:-[a-z0-9._-]+|\.(?:bak|tmp|old|wal|shm|journal))?$/;

function hasBrowserProfileDirIndicator(dirSegments: string[]): boolean {
  return dirSegments.some(
    (seg) => BROWSER_PROFILE_DIR_INDICATORS.has(seg) || seg.startsWith("google-chrome"),
  );
}

const PROFILE_ROOT_FORBIDDEN_SUBDIRS = ["secrets", "keys", "data", "browser-profiles"] as const;

export interface FindBlockedSensitivePathOptions {
  /** Node profile root directory (checked via canonical realpath regardless of literal `.nous*` naming). */
  profileRootDir?: string;
  /** Optional home directory override for deterministic testing. */
  homeDir?: string;
  /** Optional platform override for cross-OS unit testing. */
  platform?: NodeJS.Platform;
}

function isWindowsStylePath(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function resolveCanonicalPathBestEffort(rawPath: string, platform: NodeJS.Platform): string {
  const useWin = isWindowsStylePath(rawPath, platform);
  const pathMod = useWin ? win32 : posix;
  const abs = pathMod.resolve(rawPath);
  const tail: string[] = [];
  let cursor = abs;

  while (true) {
    if (existsSync(cursor)) {
      let realCursor = cursor;
      try {
        realCursor = realpathSync(cursor);
      } catch {
        realCursor = cursor;
      }
      return tail.length > 0 ? pathMod.join(realCursor, ...tail) : realCursor;
    }
    const parent = pathMod.dirname(cursor);
    if (parent === cursor) {
      return tail.length > 0 ? pathMod.join(cursor, ...tail) : cursor;
    }
    tail.unshift(pathMod.basename(cursor));
    cursor = parent;
  }
}

function isPathEqualOrInsideDir(
  candidate: string,
  dir: string,
  platform: NodeJS.Platform,
): boolean {
  const useWin = isWindowsStylePath(candidate, platform) || isWindowsStylePath(dir, platform);
  const pathMod = useWin ? win32 : posix;
  const cmpDir = useWin ? dir.toLowerCase() : dir;
  const cmpTarget = useWin ? candidate.toLowerCase() : candidate;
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

function checkLinuxVirtualFs(rawPath: string): string | null {
  if (!rawPath.startsWith("/")) return null;
  const norm = posix.normalize(rawPath);
  if (norm === "/proc" || norm.startsWith("/proc/")) return "/proc";
  if (norm === "/sys" || norm.startsWith("/sys/")) return "/sys";
  if (norm === "/dev" || norm.startsWith("/dev/")) return "/dev";
  return null;
}

function checkSingleSensitivePath(
  filePath: string,
  opts: FindBlockedSensitivePathOptions | undefined,
): string | null {
  const platform = opts?.platform ?? process.platform;

  // 1. Linux virtual filesystems (/proc/, /sys/, /dev/)
  const virtualFs = checkLinuxVirtualFs(filePath);
  if (virtualFs) {
    return virtualFs;
  }

  // 2. Realpath-resolved node profileRootDir/{secrets,keys,data,browser-profiles,profile.json}
  //    (independent of literal `.nous*` path segment naming)
  if (opts?.profileRootDir && opts.profileRootDir.trim().length > 0) {
    const useWin = isWindowsStylePath(opts.profileRootDir, platform) || isWindowsStylePath(filePath, platform);
    const pathMod = useWin ? win32 : posix;
    const canonicalProfileRoot = resolveCanonicalPathBestEffort(opts.profileRootDir.trim(), platform);
    const canonicalTarget = resolveCanonicalPathBestEffort(filePath, platform);
    for (const sub of PROFILE_ROOT_FORBIDDEN_SUBDIRS) {
      if (isPathEqualOrInsideDir(canonicalTarget, pathMod.join(canonicalProfileRoot, sub), platform)) {
        return `profileRootDir/${sub}`;
      }
    }
    const profileJsonTarget = pathMod.join(canonicalProfileRoot, "profile.json");
    const cmpTarget = useWin ? canonicalTarget.toLowerCase() : canonicalTarget;
    const cmpProfileJson = useWin ? profileJsonTarget.toLowerCase() : profileJsonTarget;
    if (cmpTarget === cmpProfileJson) {
      return "profileRootDir/profile.json";
    }
  }

  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  const lowerSegments = segments.map((s) => s.toLowerCase());
  if (lowerSegments.length === 0) return null;

  // 3. Protected credential directories & third-party credential stores
  for (let i = 0; i < lowerSegments.length; i++) {
    const seg = lowerSegments[i]!;
    if (FORBIDDEN_CREDENTIAL_DIR_SEGMENTS.has(seg)) {
      return seg;
    }
    // ~/.claude/ (entire directory)
    if (seg === ".claude") {
      return ".claude";
    }
    // ~/.codex/auth.json
    if (seg === ".codex" && lowerSegments[i + 1] === "auth.json") {
      return ".codex/auth.json";
    }
    // ~/.gemini/oauth_creds.json
    if (seg === ".gemini" && lowerSegments[i + 1] === "oauth_creds.json") {
      return ".gemini/oauth_creds.json";
    }
    // ~/.config/gh/hosts.yml, ~/.config/gcloud/, ~/.config/opencode/
    if (seg === ".config") {
      const next = lowerSegments[i + 1];
      if (next === "gcloud") {
        return ".config/gcloud";
      }
      if (next === "opencode") {
        return ".config/opencode";
      }
      if (next === "gh" && lowerSegments[i + 2] === "hosts.yml") {
        return ".config/gh/hosts.yml";
      }
    }
    // macOS Keychains directory
    if (seg === "library" && lowerSegments[i + 1] === "keychains") {
      return "Library/Keychains";
    }
  }

  const fileName = lowerSegments[lowerSegments.length - 1] ?? "";
  if (FORBIDDEN_CREDENTIAL_FILENAMES.has(fileName)) {
    return fileName;
  }
  if (fileName.endsWith(".keychain") || fileName.endsWith(".keychain-db")) {
    return fileName;
  }
  // ~/.claude.json at home directory root
  if (fileName === ".claude.json") {
    const rawHome = opts?.homeDir ?? homedir();
    const canonicalHome = resolveCanonicalPathBestEffort(rawHome, platform);
    const canonicalTarget = resolveCanonicalPathBestEffort(filePath, platform);
    if (isPathEqualOrInsideDir(canonicalTarget, canonicalHome, platform)) {
      return ".claude.json";
    }
  }
  // Browser cookie / credential DBs inside browser profile directories
  if (
    BROWSER_PROFILE_DB_BASENAMES.has(fileName) &&
    hasBrowserProfileDirIndicator(lowerSegments.slice(0, -1))
  ) {
    return `browser-db/${fileName}`;
  }

  // 4. Granular protection for paths inside `.nous*` directories
  const nousIdx = lowerSegments.slice(0, -1).findIndex((seg) => seg.startsWith(".nous"));
  if (nousIdx !== -1) {
    const nousSeg = lowerSegments[nousIdx]!;
    const subSegments = lowerSegments.slice(nousIdx + 1);
    for (const sub of subSegments) {
      if (NOUS_FORBIDDEN_SUBDIRS.has(sub)) {
        return `${nousSeg}/${sub}`;
      }
    }
    if (NOUS_FORBIDDEN_FILENAMES.has(fileName)) {
      return `${nousSeg}/${fileName}`;
    }
    if (
      (fileName === ".env" || fileName.endsWith(".env") || fileName.startsWith(".env.")) &&
      !ALLOWED_ENV_UPLOAD_NAMES.has(fileName)
    ) {
      return `${nousSeg}/${fileName}`;
    }
    if (
      NOUS_SENSITIVE_DB_RE.test(fileName) ||
      SENSITIVE_EXTENSIONS.some((ext) => fileName.endsWith(ext)) ||
      SENSITIVE_PREFIXES.some((prefix) => fileName.startsWith(prefix))
    ) {
      return `${nousSeg}/${fileName}`;
    }
  }

  return null;
}

/**
 * Checks whether a path targets a protected credential directory/file, Linux virtual filesystem
 * (`/proc/`, `/sys/`, `/dev/`), third-party CLI credential store, browser Cookie/Keychain DB,
 * realpath-resolved `profileRootDir/{secrets,keys,data,browser-profiles,profile.json}`, or a
 * sensitive sub-path inside a `.nous*` profile directory (while allowing non-secret documents
 * such as knowledge, memory, skills, bots, artifacts, and logs inside `.nous*`).
 *
 * Returns a short human-readable matched rule token when blocked, or `null` when allowed.
 */
export function findBlockedSensitivePath(
  filePath: string,
  opts?: FindBlockedSensitivePathOptions,
): string | null {
  const direct = checkSingleSensitivePath(filePath, opts);
  if (direct) return direct;
  // Also inspect canonical realpath when target or ancestor exists (blocks symlink escapes into /proc, ~/.claude, etc.)
  const platform = opts?.platform ?? process.platform;
  const canonical = resolveCanonicalPathBestEffort(filePath, platform);
  if (canonical !== filePath) {
    return checkSingleSensitivePath(canonical, opts);
  }
  return null;
}

/**
 * Checks whether the file path (case-insensitive, path-separator-agnostic) matches a high-risk
 * credential, browser profile database, keystore, or SQLite secret file.
 *
 * Defaults to `mode: "read"` for local repository reading/previewing; pass `{ mode: "upload" }`
 * for outbound agent browser file uploads where browser DB basenames and non-template `.env.*`
 * files must remain unconditionally blocked.
 */
export function isSensitiveRepoFile(
  filePath: string,
  options?: IsSensitiveRepoFileOptions,
): boolean {
  const mode: SensitiveRepoFileMode = options?.mode ?? "read";
  const segments = filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => seg.toLowerCase());
  const name = segments[segments.length - 1] ?? "";
  if (!name) return false;
  const allowedEnvNames = mode === "upload" ? ALLOWED_ENV_UPLOAD_NAMES : ALLOWED_ENV_READ_NAMES;
  if (allowedEnvNames.has(name)) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(name)) return true;
  if (BROWSER_PROFILE_DB_BASENAMES.has(name)) {
    if (mode === "upload") return true;
    if (hasBrowserProfileDirIndicator(segments.slice(0, -1))) return true;
  }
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

function isRelativeEscaping(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel) ||
    /^[a-zA-Z]:/.test(rel)
  );
}

function isPathStrictlyInside(realRoot: string, candidatePath: string): boolean {
  const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const cmpCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = relative(cmpRoot, cmpCand);
  return rel !== "" && rel !== "." && !isRelativeEscaping(rel);
}

function isPathEqualOrInside(realBase: string, candidateReal: string): boolean {
  const cmpBase = process.platform === "win32" ? realBase.toLowerCase() : realBase;
  const cmpCand = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  const rel = relative(cmpBase, cmpCand);
  return rel === "" || rel === "." || !isRelativeEscaping(rel);
}

function canonicalizeSymlinkAllowedRoots(symlinkAllowedRoots?: string[]): string[] {
  if (!symlinkAllowedRoots || symlinkAllowedRoots.length === 0) return [];
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const rawRoot of symlinkAllowedRoots) {
    if (typeof rawRoot !== "string" || !rawRoot.trim() || rawRoot.includes("\0")) {
      continue;
    }
    const absRoot = resolve(rawRoot);
    let realDir: string;
    try {
      realDir = realpathSync(absRoot);
    } catch {
      continue;
    }
    const st = safeLstat(realDir);
    if (!st || !st.isDirectory()) {
      continue;
    }
    const key = process.platform === "win32" ? realDir.toLowerCase() : realDir;
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(realDir);
    }
  }
  return resolved;
}

function isWithinCanonicalSymlinkRoots(
  realTarget: string,
  canonicalSymlinkRoots: string[],
): boolean {
  return (
    canonicalSymlinkRoots.length > 0 &&
    canonicalSymlinkRoots.some((root) => isPathEqualOrInside(root, realTarget))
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
  symlinkAllowedRoots?: string[],
): {
  realRoot: string;
  normalizedRel: string;
  realTarget: string;
  targetStat: Stats;
  canonicalSymlinkRoots: string[];
  followedExternalSymlink: boolean;
} {
  const realRoot = resolveRealRepoRoot(repoRoot, allowedBaseRoots);
  const canonicalSymlinkRoots = canonicalizeSymlinkAllowedRoots(symlinkAllowedRoots);
  const { normalizedRel, segments } = normalizeRelativeRepoPath(rawRelPath, allowEmpty);

  if (segments.length === 0) {
    const rootStat = safeLstat(realRoot);
    if (!rootStat || !rootStat.isDirectory()) {
      throw new Error(`Repository root is not a directory: "${repoRoot}"`);
    }
    return {
      realRoot,
      normalizedRel: "",
      realTarget: realRoot,
      targetStat: rootStat,
      canonicalSymlinkRoots,
      followedExternalSymlink: false,
    };
  }

  let cursor = realRoot;
  let traversedExternalSymlink = false;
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
      if (hasGitSegment(realSeg) || isGitMetadataTarget(realRoot, realSeg)) {
        throw new Error(`Path "${normalizedRel}" escapes repository root via symbolic link`);
      }
      const insideRepo = isPathStrictlyInside(realRoot, realSeg);
      const insideAllowed = isWithinCanonicalSymlinkRoots(realSeg, canonicalSymlinkRoots);
      if (!insideRepo && !insideAllowed) {
        throw new Error(`Path "${normalizedRel}" escapes repository root via symbolic link`);
      }
      if (!insideRepo) {
        traversedExternalSymlink = true;
      }
      cursor = realSeg;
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
  if (hasGitSegment(realTarget) || isGitMetadataTarget(realRoot, realTarget)) {
    throw new Error(`Path "${normalizedRel}" escapes repository root`);
  }
  const targetInsideRepo = isPathStrictlyInside(realRoot, realTarget);
  const targetInsideAllowed = isWithinCanonicalSymlinkRoots(realTarget, canonicalSymlinkRoots);
  if (!targetInsideRepo && !targetInsideAllowed) {
    throw new Error(`Path "${normalizedRel}" escapes repository root`);
  }
  const followedExternalSymlink = traversedExternalSymlink || !targetInsideRepo;

  const targetStat = safeLstat(realTarget);
  if (!targetStat) {
    throw new Error(`Path not found: "${normalizedRel}"`);
  }
  return {
    realRoot,
    normalizedRel,
    realTarget,
    targetStat,
    canonicalSymlinkRoots,
    followedExternalSymlink,
  };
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
  const {
    realRoot,
    normalizedRel,
    realTarget,
    targetStat,
    canonicalSymlinkRoots,
    followedExternalSymlink,
  } = resolveContainedRepoTarget(
    repoRoot,
    relPath,
    true,
    opts?.allowedBaseRoots,
    opts?.symlinkAllowedRoots,
  );
  if (followedExternalSymlink) {
    const blockedDir = findBlockedSensitivePath(realTarget);
    if (blockedDir) {
      throw new RepoFileError(
        "SENSITIVE_FILE_BLOCKED",
        `SENSITIVE_FILE_BLOCKED: Listing protected credential directory "${blockedDir}" via symbolic link is not allowed`,
      );
    }
  }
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
      if (hasGitSegment(realChild) || isGitMetadataTarget(realRoot, realChild)) {
        continue; // Targets .git — skip safely
      }
      const insideRepo = isPathStrictlyInside(realRoot, realChild);
      const insideAllowed = isWithinCanonicalSymlinkRoots(realChild, canonicalSymlinkRoots);
      if (!insideRepo && !insideAllowed) {
        continue; // Escapes repo root and allowed symlink roots — skip safely
      }
      if (!insideRepo && findBlockedSensitivePath(realChild)) {
        continue; // External symlink targeting protected credential/config path — skip safely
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

    if (followedExternalSymlink && findBlockedSensitivePath(childAbs)) {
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
  const { normalizedRel, realTarget, targetStat, followedExternalSymlink } =
    resolveContainedRepoTarget(
      repoRoot,
      relPath,
      false,
      opts?.allowedBaseRoots,
      opts?.symlinkAllowedRoots,
    );
  if (followedExternalSymlink) {
    const blockedPath = findBlockedSensitivePath(realTarget);
    if (blockedPath) {
      throw new RepoFileError(
        "SENSITIVE_FILE_BLOCKED",
        `SENSITIVE_FILE_BLOCKED: Reading protected credential/config path "${blockedPath}" via symbolic link is not allowed`,
      );
    }
  }
  if (
    isSensitiveRepoFile(normalizedRel, { mode: "read" }) ||
    isSensitiveRepoFile(realTarget, { mode: "read" })
  ) {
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
