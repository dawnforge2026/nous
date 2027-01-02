import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { findBlockedSensitivePath, isSensitiveRepoFile } from "@nous/git-workspace";
import { assertPathWithinAllowedRoots, resolveCanonicalPath } from "./allowed-roots.js";

export const MAX_BROWSER_UPLOAD_FILES = 10;
export const MAX_BROWSER_UPLOAD_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB

const FORBIDDEN_DIR_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube"]);

const PROFILE_ROOT_FORBIDDEN_SUBDIRS = new Set([
  "browser-profiles",
  "secrets",
  "keys",
  "data",
  "providers",
  "artifacts",
  "logs",
]);

export interface BrowserUploadGuardOptions {
  allowedRoots: string[];
  browserProfilesDir?: string;
  profileRootDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

function isWindowsPathStyle(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function isPathInsideDir(targetPath: string, dirPath: string, platform: NodeJS.Platform): boolean {
  const useWin = isWindowsPathStyle(targetPath, platform) || isWindowsPathStyle(dirPath, platform);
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

function getRelativePathSegments(
  baseDir: string,
  targetPath: string,
  platform: NodeJS.Platform,
): string[] | null {
  const useWin = isWindowsPathStyle(targetPath, platform) || isWindowsPathStyle(baseDir, platform);
  const pathMod = useWin ? win32 : posix;
  const cmpBase = useWin ? baseDir.toLowerCase() : baseDir;
  const cmpTarget = useWin ? targetPath.toLowerCase() : targetPath;
  const rel = pathMod.relative(cmpBase, cmpTarget);
  if (
    rel === ".." ||
    rel.startsWith(`..${pathMod.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    pathMod.isAbsolute(rel) ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    return null;
  }
  if (rel === "" || rel === ".") {
    return [];
  }
  return rel.split(/[\\/]+/).filter(Boolean);
}

/**
 * If `realPath` lies strictly inside a recognized Nous profile `workspaces/**` tree:
 *   1. `<profileRootDir>/workspaces/**` (when `canonicalProfileRootDir` is configured)
 *   2. `~/.nous-profiles/<profile>/workspaces/**`
 *   3. `~/.nous/workspaces/**`
 * returns the relative path segments strictly below `workspaces/` (length >= 1), or `null` otherwise.
 */
function getAllowedProfileWorkspaceTailSegments(
  realPath: string,
  canonicalHomeDir: string,
  platform: NodeJS.Platform,
  canonicalProfileRootDir?: string,
): string[] | null {
  if (canonicalProfileRootDir) {
    const useWin =
      isWindowsPathStyle(realPath, platform) ||
      isWindowsPathStyle(canonicalProfileRootDir, platform);
    const pathMod = useWin ? win32 : posix;
    const profileWorkspacesDir = pathMod.join(canonicalProfileRootDir, "workspaces");
    const tail = getRelativePathSegments(profileWorkspacesDir, realPath, platform);
    if (tail && tail.length >= 1) {
      return tail;
    }
  }

  const homeRel = getRelativePathSegments(canonicalHomeDir, realPath, platform);
  if (homeRel) {
    const first = homeRel[0]?.toLowerCase() ?? "";
    if (first === ".nous" && homeRel[1]?.toLowerCase() === "workspaces" && homeRel.length >= 3) {
      return homeRel.slice(2);
    }
    if (
      first === ".nous-profiles" &&
      homeRel.length >= 4 &&
      homeRel[2]?.toLowerCase() === "workspaces"
    ) {
      const profileName = homeRel[1]!.toLowerCase();
      if (
        profileName.length > 0 &&
        !profileName.startsWith(".") &&
        !PROFILE_ROOT_FORBIDDEN_SUBDIRS.has(profileName)
      ) {
        return homeRel.slice(3);
      }
    }
  }

  return null;
}

function findForbiddenDirectorySegment(
  realPath: string,
  canonicalHomeDir: string,
  platform: NodeJS.Platform,
  canonicalProfileRootDir?: string,
): string | null {
  const segments = realPath.split(/[\\/]+/).filter(Boolean);
  const fileName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (fileName === ".git") {
    return ".git";
  }

  const dirSegments = segments.slice(0, -1);
  for (const seg of dirSegments) {
    const lower = seg.toLowerCase();
    if (FORBIDDEN_DIR_SEGMENTS.has(lower)) {
      return lower;
    }
  }

  // Always block sensitive profileRootDir subtrees even when profileRootDir is not named `.nous*`
  if (canonicalProfileRootDir) {
    const profileRel = getRelativePathSegments(canonicalProfileRootDir, realPath, platform);
    if (profileRel && profileRel.length > 0) {
      const firstProfileSeg = profileRel[0]!.toLowerCase();
      if (PROFILE_ROOT_FORBIDDEN_SUBDIRS.has(firstProfileSeg)) {
        return `profileRootDir/${firstProfileSeg}`;
      }
      if (profileRel.length === 1 && firstProfileSeg === "profile.json") {
        return "profileRootDir/profile.json";
      }
    }
  }

  // Allow regular files strictly inside recognized profile `workspaces/**` subtrees,
  // while still blocking any nested `.nous*` directories inside `workspaces/`.
  const workspaceTail = getAllowedProfileWorkspaceTailSegments(
    realPath,
    canonicalHomeDir,
    platform,
    canonicalProfileRootDir,
  );
  if (workspaceTail) {
    for (const seg of workspaceTail.slice(0, -1)) {
      const lower = seg.toLowerCase();
      if (lower.startsWith(".nous")) {
        return lower;
      }
    }
    return null;
  }

  if (isPathInsideDir(realPath, canonicalHomeDir, platform)) {
    const homeRel = getRelativePathSegments(canonicalHomeDir, realPath, platform);
    const firstSeg = homeRel?.[0]?.toLowerCase() ?? "";
    if (firstSeg.startsWith(".nous")) {
      return `~/${firstSeg}`;
    }
  }

  for (const seg of dirSegments) {
    const lower = seg.toLowerCase();
    if (lower.startsWith(".nous")) {
      return lower;
    }
  }

  return null;
}

function hasDanglingSymlinkOnPath(rawPath: string): boolean {
  let cursor = resolve(rawPath);
  while (true) {
    try {
      const lst = lstatSync(cursor);
      if (lst.isSymbolicLink()) {
        try {
          realpathSync(cursor);
          return false;
        } catch {
          return true;
        }
      }
      return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return false;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return false;
    }
    cursor = parent;
  }
}

/**
 * Node-side security guard for `browser.action` (`action === "upload"`).
 *
 * Enforces:
 * 1. `allowedRoots: []` = unrestricted full access; when `allowedRoots` is non-empty, canonical
 *    paths must lie strictly inside `allowedRoots`.
 * 2. 1..10 file paths, each resolving via `realpathSync` (blocks missing files & symlink escapes,
 *    including dangling symlinks).
 * 3. Regular file only (`statSync().isFile()`, blocking directories/FIFOs/devices) and `<= 50 MiB`.
 * 4. Blocks `browserProfilesDir`, `profileRootDir/{browser-profiles,secrets,keys,data,providers,artifacts,logs,profile.json}`,
 *    `/proc/`, `/sys/`, `/dev/`, `~/.nous*` / `.nous*` (except regular files strictly inside
 *    `<profileRootDir>/workspaces/**`, `~/.nous-profiles/<profile>/workspaces/**`, or
 *    `~/.nous/workspaces/**`), `.git/`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, third-party
 *    credential stores (`~/.claude/`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`,
 *    `~/.config/gh/hosts.yml`, `~/.config/gcloud/`, `~/.config/opencode/`), and Keychain/Cookie DBs.
 * 5. Blocks sensitive credential/profile/database files via `@nous/git-workspace`'s `isSensitiveRepoFile()`.
 *
 * Returns canonical `realpathSync` file paths safe to forward to `BrowserBridge.executeAction()`.
 */
export function validateBrowserUploadFiles(
  files: string[] | undefined,
  opts: BrowserUploadGuardOptions,
): string[] {
  const cleanRoots = opts.allowedRoots.map((r) => r.trim()).filter(Boolean);

  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("UPLOAD_INVALID_FILES: browser upload requires non-empty files array");
  }
  if (files.length > MAX_BROWSER_UPLOAD_FILES) {
    throw new Error(
      `UPLOAD_TOO_MANY_FILES: browser upload accepts at most ${MAX_BROWSER_UPLOAD_FILES} files`,
    );
  }

  const platform = opts.platform ?? process.platform;
  const rawHome = opts.homeDir ?? homedir();
  const canonicalHomeDir = resolveCanonicalPath(rawHome, { platform });
  const rawProfilesDir = opts.browserProfilesDir ?? join(rawHome, ".nous", "browser-profiles");
  const canonicalProfilesDir = resolveCanonicalPath(rawProfilesDir, { platform });
  const canonicalProfileRootDir = opts.profileRootDir?.trim()
    ? resolveCanonicalPath(opts.profileRootDir.trim(), { platform })
    : undefined;

  const validated: string[] = [];

  for (const rawPath of files) {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new Error("UPLOAD_INVALID_FILES: browser upload file path must be a non-empty string");
    }

    let real: string;
    try {
      real = realpathSync(rawPath);
    } catch {
      if (hasDanglingSymlinkOnPath(rawPath)) {
        throw new Error("UPLOAD_SENSITIVE_PATH: browser upload cannot follow a dangling symlink");
      }
      throw new Error(`UPLOAD_FILE_NOT_FOUND: browser upload file cannot be resolved`);
    }

    if (real.trimStart().startsWith("-")) {
      throw new Error("UPLOAD_INVALID_FILES: resolved browser upload path must not start with '-'");
    }

    // Check allowedRoots confinement ONLY when allowedRoots is non-empty
    if (cleanRoots.length > 0) {
      assertPathWithinAllowedRoots(real, cleanRoots, { platform });
    }

    // Check hardened sensitive path denylist BEFORE stat/read so /proc, /sys, /dev, profileRootDir,
    // and third-party credential stores always fail with UPLOAD_SENSITIVE_PATH
    const blockedSensitive =
      findBlockedSensitivePath(rawPath, {
        profileRootDir: opts.profileRootDir,
        homeDir: rawHome,
        platform,
      }) ??
      findBlockedSensitivePath(real, {
        profileRootDir: opts.profileRootDir,
        homeDir: rawHome,
        platform,
      });
    if (blockedSensitive) {
      throw new Error(
        `UPLOAD_SENSITIVE_PATH: browser upload cannot access files inside protected path "${blockedSensitive}"`,
      );
    }

    let st;
    try {
      st = statSync(real);
    } catch {
      throw new Error("UPLOAD_FILE_NOT_FOUND: browser upload file cannot be stat'd");
    }

    if (!st.isFile()) {
      throw new Error("UPLOAD_NOT_REGULAR_FILE: browser upload target must be a regular file");
    }

    if (st.size > MAX_BROWSER_UPLOAD_FILE_BYTES) {
      throw new Error(
        `UPLOAD_FILE_TOO_LARGE: browser upload file exceeds 50 MiB limit (${st.size} bytes)`,
      );
    }

    if (isPathInsideDir(real, canonicalProfilesDir, platform)) {
      throw new Error(
        "UPLOAD_SENSITIVE_PATH: browser upload cannot access files inside browserProfilesDir",
      );
    }

    const forbiddenSeg = findForbiddenDirectorySegment(
      real,
      canonicalHomeDir,
      platform,
      canonicalProfileRootDir,
    );
    if (forbiddenSeg) {
      throw new Error(
        `UPLOAD_SENSITIVE_PATH: browser upload cannot access files inside protected directory "${forbiddenSeg}"`,
      );
    }

    if (isSensitiveRepoFile(real, { mode: "upload" })) {
      throw new Error(
        `UPLOAD_SENSITIVE_FILE: browser upload cannot access sensitive file "${basename(real)}"`,
      );
    }

    validated.push(real);
  }

  return validated;
}

/**
 * Resolves a possibly-nonexistent destination path by canonicalizing its deepest existing
 * ancestor via `realpathSync` (and rejecting dangling symlinks both at the target and along
 * any ancestor), preventing symlink escapes out of `allowedRoots` or into protected directories.
 */
function resolveDestinationCanonicalPath(rawPath: string, platform: NodeJS.Platform): string {
  const absPath = resolve(rawPath);

  // If the destination itself exists (even as a dangling symlink), inspect via lstatSync first
  try {
    const lst = lstatSync(absPath);
    if (lst.isDirectory()) {
      throw new Error("DOWNLOAD_INVALID_SAVE_PATH: browser download savePath must be a file path, not a directory");
    }
    if (lst.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = realpathSync(absPath);
      } catch {
        throw new Error(
          "DOWNLOAD_SENSITIVE_PATH: browser download savePath cannot target a dangling symlink",
        );
      }
      if (statSync(resolvedLink).isDirectory()) {
        throw new Error(
          "DOWNLOAD_INVALID_SAVE_PATH: browser download savePath must be a file path, not a directory",
        );
      }
      return resolvedLink;
    }
    return realpathSync(absPath);
  } catch (err) {
    if (err instanceof Error && /^DOWNLOAD_/.test(err.message)) {
      throw err;
    }
    // Destination does not exist yet — walk up to the deepest existing ancestor
  }

  const trailingSegments: string[] = [];
  let cursor = absPath;
  while (true) {
    let lst: ReturnType<typeof lstatSync> | null = null;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error(
          "DOWNLOAD_SENSITIVE_PATH: browser download savePath ancestor cannot be inspected",
        );
      }
    }
    if (lst) {
      let realAncestor: string;
      if (lst.isSymbolicLink()) {
        try {
          realAncestor = realpathSync(cursor);
        } catch {
          throw new Error(
            "DOWNLOAD_SENSITIVE_PATH: browser download savePath cannot traverse a dangling symlink",
          );
        }
      } else {
        realAncestor = realpathSync(cursor);
      }
      return trailingSegments.length > 0
        ? join(realAncestor, ...trailingSegments.reverse())
        : realAncestor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolveCanonicalPath(absPath, { platform });
    }
    trailingSegments.push(basename(cursor));
    cursor = parent;
  }
}

/**
 * Node-side security guard for `browser.action` (`action === "download"`, optional `savePath`)
 * and `browser.flow_run` (`op === "download"`, optional `savePath`).
 *
 * Enforces:
 * 1. Non-empty string with no NUL bytes and not starting with `-`.
 * 2. When `allowedRoots` is non-empty, the canonical target path (after resolving existing
 *    ancestors and symlinks) must lie strictly inside `allowedRoots`.
 * 3. Blocks overwriting directories, dangling symlinks (target or ancestor), `browserProfilesDir`,
 *    `profileRootDir/{browser-profiles,secrets,keys,data,providers,artifacts,logs,profile.json}`,
 *    `/proc/`, `/sys/`, `/dev/`, `~/.nous*` / `.nous*` (except regular files strictly inside
 *    `<profileRootDir>/workspaces/**`, `~/.nous-profiles/<profile>/workspaces/**`, or
 *    `~/.nous/workspaces/**`), `.git/`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, third-party
 *    credential stores, and sensitive repo/credential filenames via `isSensitiveRepoFile(..., { mode: "upload" })`.
 */
export function validateBrowserDownloadSavePath(
  rawSavePath: string | undefined,
  opts: BrowserUploadGuardOptions,
): string {
  if (typeof rawSavePath !== "string" || !rawSavePath.trim() || rawSavePath.includes("\0")) {
    throw new Error(
      "DOWNLOAD_INVALID_SAVE_PATH: browser download savePath must be a non-empty string without NUL bytes",
    );
  }
  const trimmed = rawSavePath.trim();
  if (trimmed.startsWith("-")) {
    throw new Error("DOWNLOAD_INVALID_SAVE_PATH: browser download savePath must not start with '-'");
  }

  const platform = opts.platform ?? process.platform;
  const rawHome = opts.homeDir ?? homedir();
  const canonicalHomeDir = resolveCanonicalPath(rawHome, { platform });
  const rawProfilesDir = opts.browserProfilesDir ?? join(rawHome, ".nous", "browser-profiles");
  const canonicalProfilesDir = resolveCanonicalPath(rawProfilesDir, { platform });
  const canonicalProfileRootDir = opts.profileRootDir?.trim()
    ? resolveCanonicalPath(opts.profileRootDir.trim(), { platform })
    : undefined;

  const canonicalTarget = resolveDestinationCanonicalPath(trimmed, platform);
  if (canonicalTarget.trimStart().startsWith("-")) {
    throw new Error(
      "DOWNLOAD_INVALID_SAVE_PATH: resolved browser download savePath must not start with '-'",
    );
  }

  const cleanRoots = opts.allowedRoots.map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length > 0) {
    assertPathWithinAllowedRoots(canonicalTarget, cleanRoots, { platform });
  }

  const blockedSensitive =
    findBlockedSensitivePath(trimmed, {
      profileRootDir: opts.profileRootDir,
      homeDir: rawHome,
      platform,
    }) ??
    findBlockedSensitivePath(canonicalTarget, {
      profileRootDir: opts.profileRootDir,
      homeDir: rawHome,
      platform,
    });
  if (blockedSensitive) {
    throw new Error(
      `DOWNLOAD_SENSITIVE_PATH: browser download cannot write inside protected path "${blockedSensitive}"`,
    );
  }

  if (isPathInsideDir(canonicalTarget, canonicalProfilesDir, platform)) {
    throw new Error(
      "DOWNLOAD_SENSITIVE_PATH: browser download cannot write inside browserProfilesDir",
    );
  }

  const forbiddenSeg = findForbiddenDirectorySegment(
    canonicalTarget,
    canonicalHomeDir,
    platform,
    canonicalProfileRootDir,
  );
  if (forbiddenSeg) {
    throw new Error(
      `DOWNLOAD_SENSITIVE_PATH: browser download cannot write inside protected directory "${forbiddenSeg}"`,
    );
  }

  if (isSensitiveRepoFile(canonicalTarget, { mode: "upload" })) {
    throw new Error(
      `DOWNLOAD_SENSITIVE_PATH: browser download cannot overwrite sensitive file "${basename(canonicalTarget)}"`,
    );
  }

  return canonicalTarget;
}
