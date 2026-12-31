import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { findBlockedSensitivePath, isSensitiveRepoFile } from "@nous/git-workspace";
import { assertPathWithinAllowedRoots, resolveCanonicalPath } from "./allowed-roots.js";

export const MAX_BROWSER_UPLOAD_FILES = 10;
export const MAX_BROWSER_UPLOAD_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB

const FORBIDDEN_DIR_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube"]);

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

function findForbiddenDirectorySegment(
  realPath: string,
  canonicalHomeDir: string,
  platform: NodeJS.Platform,
): string | null {
  if (isPathInsideDir(realPath, canonicalHomeDir, platform)) {
    const useWin =
      isWindowsPathStyle(realPath, platform) || isWindowsPathStyle(canonicalHomeDir, platform);
    const pathMod = useWin ? win32 : posix;
    const rel = pathMod.relative(
      useWin ? canonicalHomeDir.toLowerCase() : canonicalHomeDir,
      useWin ? realPath.toLowerCase() : realPath,
    );
    const firstSeg = rel.split(/[\\/]+/).filter(Boolean)[0]?.toLowerCase() ?? "";
    if (firstSeg.startsWith(".nous")) {
      return `~/${firstSeg}`;
    }
  }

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
    if (lower.startsWith(".nous")) {
      return lower;
    }
  }

  return null;
}

/**
 * Node-side security guard for `browser.action` (`action === "upload"`).
 *
 * Enforces:
 * 1. `allowedRoots: []` = unrestricted full access; when `allowedRoots` is non-empty, canonical
 *    paths must lie strictly inside `allowedRoots`.
 * 2. 1..10 file paths, each resolving via `realpathSync` (blocks missing files & symlink escapes).
 * 3. Regular file only (`statSync().isFile()`, blocking directories/FIFOs/devices) and `<= 50 MiB`.
 * 4. Blocks `browserProfilesDir`, `profileRootDir/{secrets,keys,data,browser-profiles,profile.json}`,
 *    `/proc/`, `/sys/`, `/dev/`, `~/.nous*` / `.nous*`, `.git/`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`,
 *    third-party credential stores (`~/.claude/`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`,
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

  const validated: string[] = [];

  for (const rawPath of files) {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new Error("UPLOAD_INVALID_FILES: browser upload file path must be a non-empty string");
    }

    let real: string;
    try {
      real = realpathSync(rawPath);
    } catch {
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

    const forbiddenSeg = findForbiddenDirectorySegment(real, canonicalHomeDir, platform);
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
