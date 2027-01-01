import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  CliInstallSource,
  CliUpdatePlan,
  CliUpdateResult,
  CliVersionEntry,
  NodeCliVersionsReport,
  Platform,
} from "@nous/protocol";
import { ensureManagedNpmToolsManifest, readInstalledNpmPackageVersion } from "./doctor.js";
import {
  currentArch,
  currentPlatform,
  findExecutableOnPath,
  resolveBundledToolBinDirs,
  resolveNpmPackageBin,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export const CLI_VERSION_CACHE_TTL_MS = 10 * 60_000;
export const CLI_VERSION_PROBE_CONCURRENCY = 3;
export const CLI_VERSION_PROBE_TIMEOUT_MS = 6_000;
export const CLI_UPDATE_TIMEOUT_MS = 180_000;

const SECRET_INLINE_PATTERNS: ReadonlyArray<{ re: RegExp; replace: string }> = [
  { re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replace: "$1 [REDACTED]" },
  { re: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}\b/gi, replace: "$1 [REDACTED]" },
  {
    re: /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie|X-API-Key|X-Auth-Token)\s*[:=]\s*[^\r\n,}"']+/gi,
    replace: "$1: [REDACTED]",
  },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g, replace: "[REDACTED]" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replace: "[REDACTED]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: "[REDACTED]" },
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|secret|token|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;}\]]+)/gi,
    replace: "$1=[REDACTED]",
  },
];

export function redactCliOutput(input: string): string {
  let out = input;
  for (const { re, replace } of SECRET_INLINE_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

/**
 * Extracts and parses a semver string from raw CLI output or release tags
 * (e.g. "v1.5.22", "rust-v0.126.0", "1.0.51 (Claude Code)", "codex-cli 0.126.1").
 */
export function extractSemverString(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^rust-v/i, "").replace(/^v(?=\d)/i, "");
  const match = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\b/.exec(cleaned);
  return match?.[1] ?? null;
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const str = extractSemverString(raw);
  if (!str) return null;
  const [core = "", pre = ""] = str.split("-", 2);
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const major = Number.parseInt(parts[0]!, 10);
  const minor = Number.parseInt(parts[1]!, 10);
  const patch = Number.parseInt(parts[2]!, 10);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  const prerelease = pre ? pre.split(".").filter(Boolean) : [];
  return { major, minor, patch, prerelease, raw: str };
}

/**
 * Standard SemVer 2.0.0 comparator: returns -1 if a < b, 0 if equal, 1 if a > b, or null if unparseable.
 */
export function compareSemver(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA) ? Number.parseInt(idA, 10) : null;
    const numB = /^\d+$/.test(idB) ? Number.parseInt(idB, 10) : null;
    if (numA !== null && numB !== null) {
      return numA < numB ? -1 : 1;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

export interface DetectedInstallSource {
  installSource: CliInstallSource;
  caskName?: string;
  npmPackage?: string;
}

const ALLOWED_BREW_CASKS: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: new Set(["claude-code", "claude-code@latest"]),
  codex: new Set(["codex", "codex@latest"]),
};

const DEFAULT_BREW_CASK: Readonly<Record<string, string>> = {
  claude: "claude-code",
  codex: "codex",
};

const ALLOWED_BREW_FORMULAS: Readonly<Record<string, string>> = {
  claude: "claude-code",
  codex: "codex",
};

const ALLOWED_NPM_PACKAGES: Readonly<Record<string, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  pi: "@earendil-works/pi-coding-agent",
  "claude-agent-acp": "@agentclientprotocol/claude-agent-acp",
  "codex-acp": "@agentclientprotocol/codex-acp",
};

const EMBEDDED_PI_SDK_PACKAGE = "@earendil-works/pi-coding-agent";
const EMBEDDED_PI_SDK_UPGRADE_NOTE =
  "Embedded Pi SDK (@earendil-works/pi-coding-agent) ships with the Nous runtime; upgrade the Nous runtime to update.";

const ALLOWED_WINGET_IDS: Readonly<Record<string, string>> = {
  claude: "Anthropic.ClaudeCode",
  codex: "OpenAI.Codex",
};

function isExistingFilePath(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Classifies how an agent CLI was installed from its resolved `realPath` (falling back to `binaryPath`).
 */
export function detectCliInstallSource(
  cliId: string,
  binaryPath: string | null | undefined,
  realPath: string | null | undefined,
): DetectedInstallSource {
  const candidates = [realPath, binaryPath]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.replace(/\\/g, "/"));

  if (candidates.length === 0) {
    return { installSource: "unknown" };
  }

  const lowerCandidates = candidates.map((p) => p.toLowerCase());

  if (cliId === "claude") {
    for (const norm of candidates) {
      const caskMatch = /\/caskroom\/(claude-code(?:@latest)?)(?:\/|$)/i.exec(norm);
      if (caskMatch?.[1]) {
        return { installSource: "homebrew_cask", caskName: caskMatch[1].toLowerCase() };
      }
      if (/\/cellar\/claude-code(?:\/|$)/i.test(norm)) {
        return { installSource: "homebrew_formula" };
      }
    }
    for (const lower of lowerCandidates) {
      if (lower.includes("/winget/packages/anthropic.claudecode_")) {
        return { installSource: "winget" };
      }
    }
    for (const lower of lowerCandidates) {
      if (
        lower.includes("/node_modules/") ||
        lower.includes("@anthropic-ai/claude-code") ||
        lower.includes("/appdata/roaming/npm/")
      ) {
        return { installSource: "npm_global", npmPackage: "@anthropic-ai/claude-code" };
      }
    }
    return { installSource: "native" };
  }

  if (cliId === "codex") {
    for (const norm of candidates) {
      const caskMatch = /\/caskroom\/(codex(?:@latest)?)(?:\/|$)/i.exec(norm);
      if (caskMatch?.[1]) {
        return { installSource: "homebrew_cask", caskName: caskMatch[1].toLowerCase() };
      }
      if (/\/cellar\/codex(?:\/|$)/i.test(norm)) {
        return { installSource: "homebrew_formula" };
      }
    }
    for (const lower of lowerCandidates) {
      if (lower.includes("/winget/packages/openai.codex_")) {
        return { installSource: "winget" };
      }
    }
    for (const lower of lowerCandidates) {
      if (
        lower.includes("/node_modules/@openai/codex") ||
        lower.includes("/node_modules/") ||
        lower.includes("/appdata/roaming/npm/")
      ) {
        return { installSource: "npm_global", npmPackage: "@openai/codex" };
      }
    }
    return { installSource: "native" };
  }

  if (cliId === "agy") {
    return { installSource: "native" };
  }

  if (cliId === "claude-agent-acp") {
    return {
      installSource: "acp_package",
      npmPackage: "@agentclientprotocol/claude-agent-acp",
    };
  }

  if (cliId === "codex-acp") {
    return {
      installSource: "acp_package",
      npmPackage: "@agentclientprotocol/codex-acp",
    };
  }

  if (cliId === "pi-acp" || cliId === "nous-pi-acp") {
    return {
      installSource: "acp_package",
      npmPackage: EMBEDDED_PI_SDK_PACKAGE,
    };
  }

  if (cliId === "pi") {
    for (const lower of lowerCandidates) {
      if (
        lower.includes("/node_modules/") ||
        lower.includes("@earendil-works/pi-coding-agent") ||
        lower.includes("/appdata/roaming/npm/")
      ) {
        return { installSource: "npm_global", npmPackage: EMBEDDED_PI_SDK_PACKAGE };
      }
    }
    return { installSource: "native" };
  }

  return { installSource: "unknown" };
}

function resolveBrewExecutable(
  lookupExecutable: (name: string, extraDirs?: string[]) => string | null,
  checkPathExists?: (p: string) => boolean,
): string | null {
  const stdDirs = ["/opt/homebrew/bin", "/usr/local/bin"];
  if (!checkPathExists && lookupExecutable !== findExecutableOnPath) {
    return lookupExecutable("brew", stdDirs);
  }
  const existsFn = checkPathExists ?? isExistingFilePath;
  for (const candidate of ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]) {
    if (existsFn(candidate)) return candidate;
  }
  return lookupExecutable("brew");
}

function resolveNpmCandidateDirs(binaryPath?: string | null, realPath?: string | null): string[] {
  const dirs: string[] = [];
  const addDir = (d: string | null | undefined) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (binaryPath) {
    addDir(dirname(binaryPath));
  }
  if (realPath) {
    const norm = realPath.replace(/\\/g, "/");
    const libNmIdx = norm.toLowerCase().indexOf("/lib/node_modules/");
    if (libNmIdx > 0) {
      addDir(join(realPath.slice(0, libNmIdx), "bin"));
    }
    const nmIdx = norm.toLowerCase().indexOf("/node_modules/");
    if (nmIdx > 0) {
      addDir(realPath.slice(0, nmIdx));
    }
  }
  if (process.execPath) {
    addDir(dirname(process.execPath));
  }
  return dirs;
}

function normalizePathForPrefixCompare(p: string): string {
  const slashes = p.trim().replace(/\\/g, "/");
  if (/^[a-zA-Z]:\/$/.test(slashes) || slashes === "/") return slashes;
  return slashes.replace(/\/+$/, "");
}

function isWindowsStylePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.includes("\\");
}

function extractNodeModulesPrefix(rawPath: string): string | null {
  const norm = normalizePathForPrefixCompare(rawPath);
  const lower = norm.toLowerCase();
  const marker = "/node_modules/";
  const idx = lower.indexOf(marker);
  if (idx <= 0) return null;
  const rawPrefix = rawPath.trim().slice(0, idx);
  return rawPrefix.replace(/[\\/]+$/, "") || null;
}

function isGlobalNpmPrefix(prefixNorm: string): boolean {
  const lower = prefixNorm.toLowerCase();
  if (lower === "/lib" || lower.endsWith("/lib")) return true;
  if (lower.endsWith("/appdata/roaming/npm")) return true;
  if (
    lower.endsWith("/program files/nodejs") ||
    lower.endsWith("/program files (x86)/nodejs")
  ) {
    return true;
  }
  return false;
}

/**
 * Detects whether a probed npm-installed CLI or ACP adapter resides inside a managed local
 * npm prefix (e.g. `~/.nous/tools` or caller-provided `npmToolsDir`) rather than a global
 * npm directory (`.../lib/node_modules`, `AppData\Roaming\npm\node_modules`).
 *
 * Returns the exact `<prefixDir>` for `npm install --prefix <prefixDir> --save`, or `null`
 * when the package should be updated globally (`npm install -g`).
 */
export function detectManagedNpmPrefix(input: {
  binaryPath?: string | null;
  realPath?: string | null;
  npmToolsDir?: string | null;
  homeDir?: string;
}): string | null {
  const candidates = [input.realPath, input.binaryPath].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  if (candidates.length === 0) return null;

  const explicitToolsDir = input.npmToolsDir?.trim()
    ? input.npmToolsDir.trim().replace(/[\\/]+$/, "")
    : null;
  const explicitToolsNorm = explicitToolsDir
    ? normalizePathForPrefixCompare(explicitToolsDir)
    : null;

  const defaultToolsDir = join(input.homeDir ?? homedir(), ".nous", "tools");
  const defaultToolsNorm = normalizePathForPrefixCompare(defaultToolsDir);

  for (const candidate of candidates) {
    const candNorm = normalizePathForPrefixCompare(candidate);
    const candLower = candNorm.toLowerCase();

    if (explicitToolsDir && explicitToolsNorm) {
      const caseInsensitive =
        isWindowsStylePath(candidate) || isWindowsStylePath(explicitToolsDir);
      const matchCand = caseInsensitive ? candLower : candNorm;
      const matchDir = caseInsensitive ? explicitToolsNorm.toLowerCase() : explicitToolsNorm;
      if (
        matchCand === matchDir ||
        matchCand.startsWith(`${matchDir}/node_modules/`) ||
        matchCand === `${matchDir}/node_modules`
      ) {
        return explicitToolsDir;
      }
    }

    const prefix = extractNodeModulesPrefix(candidate);
    if (!prefix) continue;
    const prefixNorm = normalizePathForPrefixCompare(prefix);
    if (isGlobalNpmPrefix(prefixNorm)) continue;

    const prefixLower = prefixNorm.toLowerCase();
    const caseInsensitive = isWindowsStylePath(candidate) || process.platform === "win32";
    const matchesDefault = caseInsensitive
      ? prefixLower === defaultToolsNorm.toLowerCase()
      : prefixNorm === defaultToolsNorm;
    const matchesNousToolsPattern =
      prefixLower.endsWith("/.nous/tools") ||
      /\/\.nous-profiles\/[^/]+\/tools$/.test(prefixLower);

    if (matchesDefault || matchesNousToolsPattern) {
      return prefix;
    }
  }

  return null;
}

export interface BuildCliUpdatePlanInput {
  cliId: string;
  installSource: CliInstallSource;
  installedVersion: string | null;
  binaryPath?: string | null;
  realPath?: string | null;
  npmToolsDir?: string | null;
  writable?: boolean;
  caskName?: string;
  npmPackage?: string;
  platform?: Platform;
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  checkPathExists?: (p: string) => boolean;
}

/**
 * Produces a strictly allowlisted update plan with `shell: false` execution arguments.
 * Supports one-click runnable updates for Native, Homebrew Cask/Formula, npm global / ACP adapter,
 * and Winget when the package manager binary is available and the install target is writable.
 * Falls back to `runnable: false` (copyable command) when not writable, binary is missing,
 * or install source is unknown.
 */
export function buildCliUpdatePlan(input: BuildCliUpdatePlanInput): CliUpdatePlan | null {
  const { cliId, installSource, installedVersion, binaryPath, realPath, caskName } = input;
  const platform = input.platform ?? currentPlatform();
  const writable = input.writable ?? true;
  const lookup = input.lookupExecutable ?? findExecutableOnPath;
  const existsFn = input.checkPathExists ?? isExistingFilePath;

  const nonWritableNote =
    "Install directory is not writable by the current node user; run in terminal with elevated permissions.";

  const buildHomebrewCaskPlan = (): CliUpdatePlan | null => {
    const allowedSet = ALLOWED_BREW_CASKS[cliId];
    const defaultCask = DEFAULT_BREW_CASK[cliId];
    if (!allowedSet || !defaultCask) return null;
    const normalizedCask = caskName?.trim().toLowerCase();
    const safeCask = normalizedCask && allowedSet.has(normalizedCask) ? normalizedCask : defaultCask;
    const command = `brew upgrade --cask ${safeCask}`;
    if (!writable) {
      return { runnable: false, command, execArgs: [], note: nonWritableNote };
    }
    const brewPath = resolveBrewExecutable(lookup, input.checkPathExists);
    if (!brewPath) {
      return {
        runnable: false,
        command,
        execArgs: [],
        note: "Homebrew (`brew`) executable was not found on this node; run in terminal.",
      };
    }
    return {
      runnable: true,
      command,
      execCommand: brewPath,
      execArgs: ["upgrade", "--cask", safeCask],
    };
  };

  const buildHomebrewFormulaPlan = (): CliUpdatePlan | null => {
    const safeFormula = ALLOWED_BREW_FORMULAS[cliId];
    if (!safeFormula) return null;
    const command = `brew upgrade ${safeFormula}`;
    if (!writable) {
      return { runnable: false, command, execArgs: [], note: nonWritableNote };
    }
    const brewPath = resolveBrewExecutable(lookup, input.checkPathExists);
    if (!brewPath) {
      return {
        runnable: false,
        command,
        execArgs: [],
        note: "Homebrew (`brew`) executable was not found on this node; run in terminal.",
      };
    }
    return {
      runnable: true,
      command,
      execCommand: brewPath,
      execArgs: ["upgrade", safeFormula],
    };
  };

  const buildNpmPlan = (): CliUpdatePlan | null => {
    const safePkg = ALLOWED_NPM_PACKAGES[cliId];
    if (!safePkg) return null;
    const managedPrefix = detectManagedNpmPrefix({
      binaryPath,
      realPath,
      npmToolsDir: input.npmToolsDir,
    });
    const displayPrefix = managedPrefix
      ? /\s/.test(managedPrefix)
        ? `"${managedPrefix}"`
        : managedPrefix
      : null;
    const command = managedPrefix
      ? `npm install --prefix ${displayPrefix} --save ${safePkg}@latest`
      : `npm install -g ${safePkg}@latest`;
    if (!writable) {
      return { runnable: false, command, execArgs: [], note: nonWritableNote };
    }
    const candidateDirs = resolveNpmCandidateDirs(binaryPath, realPath);
    const npmPath = lookup("npm", candidateDirs);
    if (!npmPath) {
      return {
        runnable: false,
        command,
        execArgs: [],
        note: "npm executable was not found on this node; run in terminal.",
      };
    }
    let execCommand = npmPath;
    let execArgs = managedPrefix
      ? ["install", "--prefix", managedPrefix, "--save", `${safePkg}@latest`]
      : ["install", "-g", `${safePkg}@latest`];
    if (platform === "win32" && /\.(cmd|bat)$/i.test(npmPath) && existsFn(npmPath)) {
      try {
        const unwrapped = unwrapWindowsCommandShim(npmPath, {
          platform: "win32",
          rejectUnwrappedBatch: true,
        });
        execCommand = unwrapped.command;
        execArgs = [...unwrapped.argsPrefix, ...execArgs];
      } catch {
        return {
          runnable: false,
          command,
          execArgs: [],
          note: "Unable to safely unwrap Windows npm shim without shell; run in terminal.",
        };
      }
    }
    return {
      runnable: true,
      command,
      execCommand,
      execArgs,
    };
  };

  const buildWingetPlan = (): CliUpdatePlan | null => {
    const safeId = ALLOWED_WINGET_IDS[cliId];
    if (!safeId) return null;
    const wingetArgs = [
      "upgrade",
      "--id",
      safeId,
      "-e",
      "--accept-package-agreements",
      "--accept-source-agreements",
    ];
    const command = `winget ${wingetArgs.join(" ")}`;
    if (!writable) {
      return { runnable: false, command, execArgs: [], note: nonWritableNote };
    }
    const wingetPath = lookup("winget.exe") ?? lookup("winget");
    if (!wingetPath) {
      return {
        runnable: false,
        command,
        execArgs: [],
        note: "Winget (`winget.exe`) was not found on PATH; run in terminal.",
      };
    }
    return {
      runnable: true,
      command,
      execCommand: wingetPath,
      execArgs: wingetArgs,
    };
  };

  if (cliId === "agy") {
    if (!writable) {
      return { runnable: false, command: "agy update", execArgs: [], note: nonWritableNote };
    }
    return {
      runnable: true,
      command: "agy update",
      execCommand: binaryPath ?? "agy",
      execArgs: ["update"],
    };
  }

  if (cliId === "claude") {
    if (installSource === "homebrew_cask") return buildHomebrewCaskPlan();
    if (installSource === "homebrew_formula") return buildHomebrewFormulaPlan();
    if (installSource === "npm_global") return buildNpmPlan();
    if (installSource === "winget") return buildWingetPlan();
    if (installSource !== "native") return null;
    if (!writable) {
      return { runnable: false, command: "claude update", execArgs: [], note: nonWritableNote };
    }
    return {
      runnable: true,
      command: "claude update",
      execCommand: binaryPath ?? "claude",
      execArgs: ["update"],
    };
  }

  if (cliId === "codex") {
    if (installSource === "homebrew_cask") return buildHomebrewCaskPlan();
    if (installSource === "homebrew_formula") return buildHomebrewFormulaPlan();
    if (installSource === "npm_global") return buildNpmPlan();
    if (installSource === "winget") return buildWingetPlan();
    if (installSource !== "native") return null;
    const supportsSelfUpdate =
      installedVersion !== null && (compareSemver(installedVersion, "0.126.0") ?? -1) >= 0;
    if (supportsSelfUpdate) {
      if (!writable) {
        return { runnable: false, command: "codex update", execArgs: [], note: nonWritableNote };
      }
      return {
        runnable: true,
        command: "codex update",
        execCommand: binaryPath ?? "codex",
        execArgs: ["update"],
      };
    }
    return {
      runnable: false,
      command: "codex update",
      execArgs: [],
      note: "Self-update (`codex update`) requires Codex CLI >= 0.126.0; upgrade via GitHub Releases first.",
    };
  }

  if (cliId === "claude-agent-acp" || cliId === "codex-acp") {
    return buildNpmPlan();
  }

  if (cliId === "nous-pi-acp" || cliId === "pi-acp") {
    return {
      runnable: false,
      command: "Upgrade Nous runtime",
      execArgs: [],
      note: EMBEDDED_PI_SDK_UPGRADE_NOTE,
    };
  }

  if (cliId === "pi") {
    if (installSource === "npm_global") return buildNpmPlan();
    return null;
  }

  return null;
}

export function isInstallDirWritable(targetPath: string | null | undefined): boolean {
  if (!targetPath) return false;
  try {
    accessSync(dirname(targetPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

let cachedLinuxLibc: "glibc" | "musl" | null = null;

export function detectLinuxLibc(): "glibc" | "musl" | undefined {
  if (process.platform !== "linux") return undefined;
  if (cachedLinuxLibc) return cachedLinuxLibc;
  // Avoid `process.report.getReport()` which triggers synchronous reverse-DNS
  // (`getnameinfo`) on open sockets and can stall the event loop for ~10s.
  try {
    const maps = readFileSync("/proc/self/maps", "utf-8");
    if (/(?:^|\/)ld-musl-|libc\.musl-/.test(maps)) {
      cachedLinuxLibc = "musl";
      return cachedLinuxLibc;
    }
    if (/(?:^|\/)libc\.so(?:\.|$)|(?:^|\/)ld-linux/.test(maps)) {
      cachedLinuxLibc = "glibc";
      return cachedLinuxLibc;
    }
  } catch {
    // Fallback to dynamic loader path check when /proc is unavailable
  }
  const loaderArch = process.arch === "arm64" ? "aarch64" : "x86_64";
  cachedLinuxLibc = existsSync(`/lib/ld-musl-${loaderArch}.so.1`) ? "musl" : "glibc";
  return cachedLinuxLibc;
}

interface CachedVersionProbe {
  fingerprint: string;
  installedVersion: string | null;
  rawVersionOutput: string | null;
  probeError: string | null;
  checkedAt: number;
}

export class CliVersionProbeCache {
  private readonly entries = new Map<string, CachedVersionProbe>();

  constructor(private readonly ttlMs: number = CLI_VERSION_CACHE_TTL_MS) {}

  public get(cliId: string, fingerprint: string, now = Date.now()): CachedVersionProbe | null {
    const hit = this.entries.get(cliId);
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) return null;
    if (now - hit.checkedAt >= this.ttlMs) {
      this.entries.delete(cliId);
      return null;
    }
    return hit;
  }

  public set(cliId: string, entry: CachedVersionProbe): void {
    this.entries.set(cliId, entry);
  }

  public invalidate(cliId?: string): void {
    if (cliId) {
      this.entries.delete(cliId);
    } else {
      this.entries.clear();
    }
  }
}

const defaultProbeCache = new CliVersionProbeCache();

export function invalidateCliVersionCache(cliId?: string): void {
  defaultProbeCache.invalidate(cliId);
}

export interface CliExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type CliExecFn = (
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<CliExecResult>;

async function defaultExecCli(
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<CliExecResult> {
  const resolved = unwrapWindowsCommandShim(binary, { rejectUnwrappedBatch: true });
  const env = resolved.extraEnv ? sanitizeSubprocessEnv(resolved.extraEnv, opts.env) : opts.env;
  try {
    const { stdout, stderr } = await execFileAsync(
      resolved.command,
      [...resolved.argsPrefix, ...args],
      {
        timeout: opts.timeoutMs,
        shell: false,
        windowsHide: true,
        env,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" && e.stderr.trim() ? e.stderr : (e.message ?? String(err)),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function runWithConcurrencyLimit<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  const safeLimit = Math.max(1, limit);
  const results = new Array<T>(tasks.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < tasks.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await tasks[idx]!();
    }
  }

  const workers = Array.from({ length: Math.min(safeLimit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

interface AgentCliSpec {
  id: "agy" | "claude" | "codex";
  displayName: string;
  binName: string;
  providerId: string;
}

const AGENT_CLI_SPECS: readonly AgentCliSpec[] = [
  { id: "agy", displayName: "Antigravity CLI", binName: "agy", providerId: "agy-acp" },
  { id: "claude", displayName: "Claude Code", binName: "claude", providerId: "claude-acp" },
  { id: "codex", displayName: "Codex CLI", binName: "codex", providerId: "codex-acp" },
];

const ACP_ADAPTER_SPECS: ReadonlyArray<{
  id: "claude-agent-acp" | "codex-acp";
  displayName: string;
  pkgName: string;
  providerId: string;
}> = [
  {
    id: "claude-agent-acp",
    displayName: "Claude Agent ACP",
    pkgName: "@agentclientprotocol/claude-agent-acp",
    providerId: "claude-acp",
  },
  {
    id: "codex-acp",
    displayName: "Codex ACP",
    pkgName: "@agentclientprotocol/codex-acp",
    providerId: "codex-acp",
  },
];

function readPkgJsonVersion(pkgJsonPath: string): { version: string; path: string } | null {
  try {
    if (!existsSync(pkgJsonPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return { version: parsed.version.trim(), path: dirname(pkgJsonPath) };
    }
  } catch {
    // ignore malformed package.json
  }
  return null;
}

function findPiSdkRelativeToPath(anchorPath: string): { version: string; path: string } | null {
  let cursor = dirname(resolve(anchorPath));
  const parts = EMBEDDED_PI_SDK_PACKAGE.split("/");
  for (let depth = 0; depth < 6; depth++) {
    const direct = readPkgJsonVersion(join(cursor, "node_modules", ...parts, "package.json"));
    if (direct) return direct;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  try {
    const req = createRequire(resolve(anchorPath));
    const resolvedPkg = req.resolve(`${EMBEDDED_PI_SDK_PACKAGE}/package.json`);
    return readPkgJsonVersion(resolvedPkg);
  } catch {
    return null;
  }
}

export function extractEmbeddedPiSdkVersionFromOutput(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const scopedMatch = /@earendil-works\/pi-coding-agent[^\d]*(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)/i.exec(
    raw,
  );
  if (scopedMatch?.[1]) return scopedMatch[1];
  const sdkMatch = /\bpi-coding-agent[^\d]*(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)/i.exec(raw);
  if (sdkMatch?.[1]) return sdkMatch[1];
  return null;
}

async function probeEmbeddedPiSdkEntry(params: {
  opts: ProbeLocalCliVersionsOptions;
  searchDirs: string[];
  lookup: (name: string, extraDirs?: string[]) => string | null;
  resolveReal: (p: string) => string;
  checkWritable: (p: string) => boolean;
  execCli: CliExecFn;
  readNpm: (
    pkgName: string,
    opts: { npmToolsDir?: string; extraBinDirs?: string[] },
  ) => { version: string; path: string } | null;
  platform: Platform;
  checkedAt: number;
}): Promise<CliVersionEntry | null> {
  const { opts, searchDirs, lookup, resolveReal, checkWritable, execCli, readNpm, platform, checkedAt } =
    params;

  let sdkPkg = readNpm(EMBEDDED_PI_SDK_PACKAGE, {
    npmToolsDir: opts.npmToolsDir,
    extraBinDirs: searchDirs,
  });

  // Only inspect workspace/packaged sibling paths on real filesystem when not using a custom mock readNpmPackage
  const usingDefaultReadNpm = !opts.readNpmPackage;
  const piAcpBin =
    lookup("nous-pi-acp", searchDirs) ??
    (usingDefaultReadNpm ? resolveNpmPackageBin("@nous/provider-pi-acp", "nous-pi-acp") : null);

  if (!sdkPkg && usingDefaultReadNpm) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidateAnchors = [
      resolve(moduleDir, "..", "..", "provider-pi-acp", "package.json"),
      resolve(moduleDir, "..", "..", "provider-pi-acp", "dist", "cli.js"),
      ...(piAcpBin ? [resolveReal(piAcpBin), piAcpBin] : []),
    ];
    for (const anchor of candidateAnchors) {
      if (!existsSync(anchor)) continue;
      const found = findPiSdkRelativeToPath(anchor);
      if (found) {
        sdkPkg = found;
        break;
      }
    }
  }

  let installedVersion: string | null = sdkPkg
    ? (extractSemverString(sdkPkg.version) ?? sdkPkg.version)
    : null;
  let rawVersionOutput: string | null = sdkPkg ? sdkPkg.version : null;
  const resolvedPath = sdkPkg?.path ?? (piAcpBin ? resolveReal(piAcpBin) : null);

  if (!installedVersion && piAcpBin) {
    try {
      const res = await execCli(piAcpBin, ["--version"], {
        timeoutMs: CLI_VERSION_PROBE_TIMEOUT_MS,
        env: buildProbeEnv(),
      });
      const firstLine = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? "";
      if (firstLine) {
        rawVersionOutput = redactCliOutput(firstLine).slice(0, 256);
        installedVersion = extractEmbeddedPiSdkVersionFromOutput(rawVersionOutput);
      }
    } catch {
      // ignore fallback probe failure
    }
  }

  if (!installedVersion && !sdkPkg) {
    return null;
  }

  const writable = resolvedPath ? checkWritable(resolvedPath) : false;
  return {
    id: "nous-pi-acp",
    displayName: "Pi (Embedded SDK)",
    category: "acp_adapter",
    providerId: "pi-acp",
    installed: true,
    installedVersion,
    rawVersionOutput,
    latestVersion: null,
    status: "unknown",
    installSource: "acp_package",
    npmPackage: EMBEDDED_PI_SDK_PACKAGE,
    binaryPath: piAcpBin ?? resolvedPath,
    realPath: resolvedPath,
    writable,
    updatePlan: buildCliUpdatePlan({
      cliId: "nous-pi-acp",
      installSource: "acp_package",
      installedVersion,
      binaryPath: piAcpBin ?? resolvedPath,
      realPath: resolvedPath,
      writable,
      npmPackage: EMBEDDED_PI_SDK_PACKAGE,
      platform,
      lookupExecutable: lookup,
    }),
    checkedAt,
    lookupError: null,
    probeError: null,
  };
}

export interface ProbeLocalCliVersionsOptions {
  force?: boolean;
  extraBinDirs?: string[];
  npmToolsDir?: string;
  platform?: Platform;
  arch?: "x64" | "arm64";
  libc?: "glibc" | "musl";
  cache?: CliVersionProbeCache;
  now?: () => number;
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  resolveRealPath?: (p: string) => string;
  statFile?: (p: string) => { mtimeMs: number; size: number };
  checkWritable?: (p: string) => boolean;
  execCli?: CliExecFn;
  readNpmPackage?: (
    pkgName: string,
    opts: { npmToolsDir?: string; extraBinDirs?: string[] },
  ) => { version: string; path: string } | null;
}

function buildProbeEnv(): NodeJS.ProcessEnv {
  return sanitizeSubprocessEnv(process.env, {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
  });
}

function computeBinaryFingerprint(
  realPath: string,
  statFn: (p: string) => { mtimeMs: number; size: number },
): string {
  try {
    const st = statFn(realPath);
    return `${realPath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return `${realPath}:0:0`;
  }
}

export async function probeLocalCliVersions(
  opts: ProbeLocalCliVersionsOptions = {},
): Promise<NodeCliVersionsReport> {
  const nowFn = opts.now ?? Date.now;
  const checkedAt = nowFn();
  const platform = opts.platform ?? currentPlatform();
  const arch = opts.arch ?? currentArch();
  const libc = opts.libc ?? (platform === "linux" ? detectLinuxLibc() : undefined);
  const cache = opts.cache ?? defaultProbeCache;
  const effectiveExtraDirs = [
    ...(opts.npmToolsDir ? [join(resolve(opts.npmToolsDir), "node_modules", ".bin")] : []),
    ...(opts.extraBinDirs ?? []),
  ];
  const searchDirs = resolveBundledToolBinDirs({ extraDirs: effectiveExtraDirs });
  const lookup = opts.lookupExecutable ?? findExecutableOnPath;
  const resolveReal =
    opts.resolveRealPath ??
    ((p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    });
  const statFn =
    opts.statFile ??
    ((p: string) => {
      const st = statSync(p);
      return { mtimeMs: st.mtimeMs, size: st.size };
    });
  const checkWritable = opts.checkWritable ?? isInstallDirWritable;
  const execCli = opts.execCli ?? defaultExecCli;
  const readNpm = opts.readNpmPackage ?? readInstalledNpmPackageVersion;

  let allCached = true;
  let anyProbed = false;

  const tasks = AGENT_CLI_SPECS.map((spec) => async (): Promise<CliVersionEntry> => {
    let binaryPath: string | null = null;
    let realPath: string | null = null;
    let detected: DetectedInstallSource = { installSource: "unknown" };
    let writable = false;

    try {
      binaryPath = lookup(spec.binName, searchDirs);
      if (!binaryPath) {
        return {
          id: spec.id,
          displayName: spec.displayName,
          category: "agent_cli",
          providerId: spec.providerId,
          installed: false,
          installedVersion: null,
          rawVersionOutput: null,
          latestVersion: null,
          status: "not_installed",
          installSource: "unknown",
          binaryPath: null,
          realPath: null,
          writable: false,
          updatePlan: null,
          checkedAt,
          lookupError: null,
          probeError: null,
        };
      }

      anyProbed = true;
      realPath = resolveReal(binaryPath);
      let effectiveRealPath = realPath;
      if (platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
        try {
          const unwrapped = unwrapWindowsCommandShim(binaryPath, {
            platform,
            rejectUnwrappedBatch: false,
          });
          const target = unwrapped.argsPrefix[0] ?? unwrapped.command;
          if (target && target !== binaryPath) {
            effectiveRealPath = target;
          }
        } catch {
          // ignore; execCli will surface any shim issue cleanly
        }
      }
      detected = detectCliInstallSource(spec.id, binaryPath, effectiveRealPath);
      writable = checkWritable(realPath);
      const fingerprint = computeBinaryFingerprint(realPath, statFn);

      let installedVersion: string | null = null;
      let rawVersionOutput: string | null = null;
      let probeError: string | null = null;
      let entryCheckedAt = checkedAt;

      const cached = opts.force ? null : cache.get(spec.id, fingerprint, checkedAt);
      if (cached) {
        installedVersion = cached.installedVersion;
        rawVersionOutput = cached.rawVersionOutput;
        probeError = cached.probeError;
        entryCheckedAt = cached.checkedAt;
      } else {
        allCached = false;
        const res = await execCli(binaryPath, ["--version"], {
          timeoutMs: CLI_VERSION_PROBE_TIMEOUT_MS,
          env: buildProbeEnv(),
        });
        const firstLine = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? "";
        rawVersionOutput = firstLine ? redactCliOutput(firstLine).slice(0, 256) : null;
        installedVersion = extractSemverString(rawVersionOutput);
        if (res.exitCode !== 0 && !installedVersion) {
          probeError = redactCliOutput(res.stderr.trim() || `Exit code ${res.exitCode ?? "unknown"}`).slice(
            0,
            256,
          );
        }
        cache.set(spec.id, {
          fingerprint,
          installedVersion,
          rawVersionOutput,
          probeError,
          checkedAt,
        });
      }

      const updatePlan = buildCliUpdatePlan({
        cliId: spec.id,
        installSource: detected.installSource,
        installedVersion,
        binaryPath,
        realPath: effectiveRealPath,
        npmToolsDir: opts.npmToolsDir,
        writable,
        caskName: detected.caskName,
        npmPackage: detected.npmPackage,
        platform,
        lookupExecutable: lookup,
      });

      return {
        id: spec.id,
        displayName: spec.displayName,
        category: "agent_cli",
        providerId: spec.providerId,
        installed: true,
        installedVersion,
        rawVersionOutput,
        latestVersion: null,
        status: probeError && !installedVersion ? "error" : "unknown",
        installSource: detected.installSource,
        ...(detected.caskName ? { caskName: detected.caskName } : {}),
        ...(detected.npmPackage ? { npmPackage: detected.npmPackage } : {}),
        binaryPath,
        realPath,
        writable,
        updatePlan,
        checkedAt: entryCheckedAt,
        lookupError: null,
        probeError,
      };
    } catch (err) {
      allCached = false;
      const safeErr = redactCliOutput(err instanceof Error ? err.message : String(err)).slice(0, 256);
      return {
        id: spec.id,
        displayName: spec.displayName,
        category: "agent_cli",
        providerId: spec.providerId,
        installed: Boolean(binaryPath),
        installedVersion: null,
        rawVersionOutput: null,
        latestVersion: null,
        status: "error",
        installSource: detected.installSource,
        ...(detected.caskName ? { caskName: detected.caskName } : {}),
        ...(detected.npmPackage ? { npmPackage: detected.npmPackage } : {}),
        binaryPath,
        realPath,
        writable,
        updatePlan: null,
        checkedAt,
        lookupError: null,
        probeError: safeErr,
      };
    }
  });

  const agentEntries = await runWithConcurrencyLimit(tasks, CLI_VERSION_PROBE_CONCURRENCY);

  const acpEntries: CliVersionEntry[] = [];
  for (const spec of ACP_ADAPTER_SPECS) {
    try {
      const pkg = readNpm(spec.pkgName, {
        npmToolsDir: opts.npmToolsDir,
        extraBinDirs: searchDirs,
      });
      if (!pkg) continue;
      const writable = checkWritable(pkg.path);
      acpEntries.push({
        id: spec.id,
        displayName: spec.displayName,
        category: "acp_adapter",
        providerId: spec.providerId,
        installed: true,
        installedVersion: extractSemverString(pkg.version) ?? pkg.version,
        rawVersionOutput: pkg.version,
        latestVersion: null,
        status: "unknown",
        installSource: "acp_package",
        npmPackage: spec.pkgName,
        binaryPath: pkg.path,
        realPath: pkg.path,
        writable,
        updatePlan: buildCliUpdatePlan({
          cliId: spec.id,
          installSource: "acp_package",
          installedVersion: pkg.version,
          binaryPath: pkg.path,
          realPath: pkg.path,
          npmToolsDir: opts.npmToolsDir,
          writable,
          npmPackage: spec.pkgName,
          platform,
          lookupExecutable: lookup,
        }),
        checkedAt,
        lookupError: null,
        probeError: null,
      });
    } catch (err) {
      const safeErr = redactCliOutput(err instanceof Error ? err.message : String(err)).slice(0, 256);
      acpEntries.push({
        id: spec.id,
        displayName: spec.displayName,
        category: "acp_adapter",
        providerId: spec.providerId,
        installed: false,
        installedVersion: null,
        rawVersionOutput: null,
        latestVersion: null,
        status: "error",
        installSource: "acp_package",
        npmPackage: spec.pkgName,
        binaryPath: null,
        realPath: null,
        writable: false,
        updatePlan: null,
        checkedAt,
        lookupError: null,
        probeError: safeErr,
      });
    }
  }

  const embeddedPiEntry = await probeEmbeddedPiSdkEntry({
    opts,
    searchDirs,
    lookup,
    resolveReal,
    checkWritable,
    execCli,
    readNpm,
    platform,
    checkedAt,
  });
  if (embeddedPiEntry) {
    acpEntries.push(embeddedPiEntry);
  }

  // Optional standalone global `pi` CLI binary probe (only reported if separately installed on PATH)
  const standalonePiEntries: CliVersionEntry[] = [];
  const standalonePiBin = lookup("pi", searchDirs);
  if (standalonePiBin) {
    try {
      const piRealPath = resolveReal(standalonePiBin);
      const embeddedReal = embeddedPiEntry?.realPath ?? null;
      if (!embeddedReal || piRealPath !== embeddedReal) {
        anyProbed = true;
        const piDetected = detectCliInstallSource("pi", standalonePiBin, piRealPath);
        const piWritable = checkWritable(piRealPath);
        const fingerprint = computeBinaryFingerprint(piRealPath, statFn);
        let installedVersion: string | null = null;
        let rawVersionOutput: string | null = null;
        let probeError: string | null = null;
        let entryCheckedAt = checkedAt;

        const cached = opts.force ? null : cache.get("pi", fingerprint, checkedAt);
        if (cached) {
          installedVersion = cached.installedVersion;
          rawVersionOutput = cached.rawVersionOutput;
          probeError = cached.probeError;
          entryCheckedAt = cached.checkedAt;
        } else {
          allCached = false;
          const res = await execCli(standalonePiBin, ["--version"], {
            timeoutMs: CLI_VERSION_PROBE_TIMEOUT_MS,
            env: buildProbeEnv(),
          });
          const firstLine = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? "";
          rawVersionOutput = firstLine ? redactCliOutput(firstLine).slice(0, 256) : null;
          installedVersion = extractSemverString(rawVersionOutput);
          if (res.exitCode !== 0 && !installedVersion) {
            probeError = redactCliOutput(
              res.stderr.trim() || `Exit code ${res.exitCode ?? "unknown"}`,
            ).slice(0, 256);
          }
          cache.set("pi", {
            fingerprint,
            installedVersion,
            rawVersionOutput,
            probeError,
            checkedAt,
          });
        }

        standalonePiEntries.push({
          id: "pi",
          displayName: "Pi CLI",
          category: "agent_cli",
          providerId: "pi-acp",
          installed: true,
          installedVersion,
          rawVersionOutput,
          latestVersion: null,
          status: probeError && !installedVersion ? "error" : "unknown",
          installSource: piDetected.installSource,
          ...(piDetected.npmPackage ? { npmPackage: piDetected.npmPackage } : {}),
          binaryPath: standalonePiBin,
          realPath: piRealPath,
          writable: piWritable,
          updatePlan: buildCliUpdatePlan({
            cliId: "pi",
            installSource: piDetected.installSource,
            installedVersion,
            binaryPath: standalonePiBin,
            realPath: piRealPath,
            npmToolsDir: opts.npmToolsDir,
            writable: piWritable,
            npmPackage: piDetected.npmPackage,
            platform,
            lookupExecutable: lookup,
          }),
          checkedAt: entryCheckedAt,
          lookupError: null,
          probeError,
        });
      }
    } catch {
      // ignore non-fatal standalone pi probe errors
    }
  }

  return {
    platform,
    arch,
    ...(libc ? { libc } : {}),
    status: "ok",
    checkedAt,
    cached: anyProbed && allCached && !opts.force,
    entries: [...agentEntries, ...standalonePiEntries, ...acpEntries],
    outdatedCount: 0,
    error: null,
  };
}

export interface RunLocalCliUpdateOptions extends ProbeLocalCliVersionsOptions {
  cli: string;
}

/**
 * Executes an owner-approved allowlisted update plan (Native, Homebrew Cask/Formula,
 * npm global / ACP package, or Winget) only after confirming `runnable === true` and
 * `writable === true`, invalidates cache, and re-probes `--version`.
 */
export async function runLocalCliUpdate(
  opts: RunLocalCliUpdateOptions,
): Promise<CliUpdateResult> {
  const nowFn = opts.now ?? Date.now;
  const cache = opts.cache ?? defaultProbeCache;
  const execCli = opts.execCli ?? defaultExecCli;
  const cliId = opts.cli.trim();

  const before = await probeLocalCliVersions({ ...opts, force: true });
  const entry = before.entries.find((e) => e.id === cliId);

  if (!entry || !entry.installed) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: null,
      newVersion: null,
      verified: false,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: `CLI "${cliId}" is not installed on this node.`,
      updatedAt: nowFn(),
    };
  }

  if (!entry.updatePlan?.runnable || !entry.updatePlan.execCommand) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: entry.installedVersion,
      newVersion: entry.installedVersion,
      verified: false,
      command: entry.updatePlan?.command,
      stdout: "",
      stderr: "",
      exitCode: null,
      error:
        entry.updatePlan?.note ??
        `CLI "${cliId}" (${entry.installSource}) must be updated manually via: ${entry.updatePlan?.command ?? "package manager"}`,
      updatedAt: nowFn(),
    };
  }

  if (!entry.writable) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: entry.installedVersion,
      newVersion: entry.installedVersion,
      verified: false,
      command: entry.updatePlan.command,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: `Install directory for "${cliId}" is not writable by the current node user.`,
      updatedAt: nowFn(),
    };
  }

  const managedPrefix = entry.updatePlan.execArgs.includes("--prefix")
    ? detectManagedNpmPrefix({
        binaryPath: entry.binaryPath,
        realPath: entry.realPath,
        npmToolsDir: opts.npmToolsDir,
      })
    : null;
  if (managedPrefix) {
    ensureManagedNpmToolsManifest(managedPrefix);
  }

  const execDir = dirname(entry.updatePlan.execCommand);
  const currentPath = process.env.PATH ?? "";
  const pathParts = currentPath.split(delimiter).filter(Boolean);
  const augmentedPath =
    execDir && execDir !== "." && !pathParts.includes(execDir)
      ? [execDir, ...pathParts].join(delimiter)
      : currentPath;
  const updateEnv = sanitizeSubprocessEnv(process.env, {
    ...(augmentedPath ? { PATH: augmentedPath } : {}),
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
  });
  const res = await execCli(entry.updatePlan.execCommand, entry.updatePlan.execArgs, {
    timeoutMs: CLI_UPDATE_TIMEOUT_MS,
    env: updateEnv,
  });

  cache.invalidate(cliId);
  const after = await probeLocalCliVersions({ ...opts, force: true });
  const afterEntry = after.entries.find((e) => e.id === cliId);
  const newVersion = afterEntry?.installedVersion ?? null;
  const verified = res.exitCode === 0 && Boolean(newVersion);

  return {
    ok: res.exitCode === 0,
    cli: cliId,
    previousVersion: entry.installedVersion,
    newVersion,
    verified,
    command: entry.updatePlan.command,
    stdout: redactCliOutput(res.stdout).slice(0, 8192),
    stderr: redactCliOutput(res.stderr).slice(0, 8192),
    exitCode: res.exitCode,
    error:
      res.exitCode === 0
        ? null
        : redactCliOutput(res.stderr.trim() || `Update failed with exit code ${res.exitCode ?? 1}`).slice(
            0,
            512,
          ),
    updatedAt: nowFn(),
  };
}
