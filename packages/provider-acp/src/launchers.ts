import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findExecutableOnPath,
  resolveNpmPackageBin,
  unwrapWindowsCommandShim,
} from "@nous/node-runtimes";
import type { AcpPermissionPolicy, PiMcpExposure, ProfileProviderConfig } from "@nous/protocol";
import {
  detectProviderFamily,
  mergeCliBypassArgs,
  stripCliBypassFlags,
  type AcpProviderFamily,
  type AcpServerLaunchConfig,
} from "./acp-adapter.js";

export interface ResolvedCommand {
  command: string;
  argsPrefix: string[];
  extraEnv?: Record<string, string>;
}

export interface AgyAcpLauncherOptions {
  id?: string;
  executable?: string;
  appDataDir?: string;
  geminiDir?: string;
  additionalReadDirs?: string[];
  /** When true, drops non-existent directories from `additionalReadDirs` instead of passing them. */
  ignoreMissingReadDirs?: boolean;
  acpPermissionPolicy?: AcpPermissionPolicy;
  permissionArgs?: string[];
  extraArgs?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  initializeTimeoutMs?: number;
  setupRpcTimeoutMs?: number;
  setupRpcColdStartRetries?: number;
  turnInactivityTimeoutMs?: number;
  backgroundTaskHeartbeatMaxMs?: number;
  idleTimeoutMs?: number;
}

export interface StandardAcpLauncherOptions {
  id?: string;
  executable?: string;
  acpPermissionPolicy?: AcpPermissionPolicy;
  extraArgs?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  initializeTimeoutMs?: number;
  setupRpcTimeoutMs?: number;
  setupRpcColdStartRetries?: number;
  turnInactivityTimeoutMs?: number;
  backgroundTaskHeartbeatMaxMs?: number;
  idleTimeoutMs?: number;
}

export interface PiAcpLauncherOptions extends StandardAcpLauncherOptions {
  piAgentDir?: string;
  piMcpExposure?: PiMcpExposure;
  piDirectMcpTools?: string[];
}

export interface DiscoverAcpProvidersOptions {
  extraBinDirs?: string[];
  appDataDir?: string;
  geminiDir?: string;
  piAgentDir?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  piMcpExposure?: PiMcpExposure;
  piDirectMcpTools?: string[];
  additionalReadDirs?: string[];
  acpPermissionPolicy?: AcpPermissionPolicy;
  customProviders?: Array<AcpServerLaunchConfig | ProfileProviderConfig>;
  /** Override PATH lookup for deterministic unit testing. */
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
}

/**
 * Validates, resolves, and deduplicates optional extra read-only workspace directories
 * for ACP sandboxes (e.g. `agy acp --add-dir`). Empty/whitespace entries are ignored.
 * When `onlyExisting` is true, non-existent filesystem paths are skipped gracefully.
 */
export function normalizeAdditionalReadDirs(
  dirs?: readonly string[],
  opts: { onlyExisting?: boolean } = {},
): string[] {
  if (!Array.isArray(dirs) || dirs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = resolve(trimmed);
    const dedupKey =
      process.platform === "win32" || process.platform === "darwin"
        ? normalized.toLowerCase()
        : normalized;
    if (seen.has(dedupKey)) continue;
    if (opts.onlyExisting && !existsSync(normalized)) continue;
    seen.add(dedupKey);
    out.push(normalized);
  }
  return out;
}

const DEFAULT_AGY_ENV_ALLOWLIST = ["GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_CLOUD_PROJECT"];

/**
 * macOS seatbelt XPC/Mach services required by Antigravity (`agy acp`) for Keychain
 * credential retrieval, TLS certificate trust evaluation, and proxy/network configuration.
 */
export const DEFAULT_AGY_SANDBOX_MACH_LOOKUP = [
  "com.apple.SecurityServer",
  "com.apple.securityd",
  "com.apple.securityd.xpc",
  "com.apple.trustd.agent",
  "com.apple.SystemConfiguration.configd",
] as const;

function extractGeminiDirFromArgs(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--gemini-dir" && i + 1 < args.length && args[i + 1]?.trim()) {
      return args[i + 1]!.trim();
    }
    if (arg.startsWith("--gemini-dir=")) {
      const val = arg.slice("--gemini-dir=".length).trim();
      if (val) return val;
    }
  }
  return undefined;
}
const DEFAULT_CODEX_ENV_ALLOWLIST = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "CODEX_CONFIG",
  "INITIAL_AGENT_MODE",
];
const DEFAULT_CLAUDE_ENV_ALLOWLIST = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "IS_SANDBOX",
];
const DEFAULT_GEMINI_ENV_ALLOWLIST = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"];
const DEFAULT_OPENCODE_ENV_ALLOWLIST = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_PERMISSION",
  "OPENCODE_CONFIG_CONTENT",
];
const DEFAULT_PI_ENV_ALLOWLIST = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "OLLAMA_HOST",
  "PI_CODING_AGENT_DIR",
  "PI_SKIP_VERSION_CHECK",
];

const LAUNCHERS_MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the bundled or workspace `nous-pi-acp` entrypoint when installed alongside Nous.
 */
export function resolveBundledPiAcpBinary(): string | null {
  const workspaceCli = resolve(LAUNCHERS_MODULE_DIR, "..", "..", "provider-pi-acp", "dist", "cli.js");
  if (existsSync(workspaceCli)) {
    return workspaceCli;
  }
  return resolveNpmPackageBin("@nous/provider-pi-acp", "nous-pi-acp");
}

function isWindowsAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function isPosixAbsolutePath(p: string): boolean {
  return p.startsWith("/");
}

/**
 * `agy acp` rejects absolute paths for `--app-data-dir` (`must not be absolute`).
 * - Relative paths are passed through verbatim.
 * - Absolute paths inside `baseDir` (`geminiDir` or `join(homedir(), ".gemini")`) are converted to a safe relative path.
 * - Absolute paths outside `baseDir` or on another Windows drive throw an explicit actionable error.
 */
export function normalizeAgyAppDataDir(
  appDataDir: string,
  opts: { baseDir?: string; platform?: NodeJS.Platform } = {},
): string {
  const raw = appDataDir.trim();
  if (!raw) {
    throw new Error("agy acp --app-data-dir must be a non-empty relative path");
  }

  const winAbs = isWindowsAbsolutePath(raw);
  const posixAbs = isPosixAbsolutePath(raw);
  if (!winAbs && !posixAbs) {
    return raw;
  }

  const useWin = winAbs || opts.platform === "win32";
  const pathMod = useWin ? win32 : posix;
  const baseDir = (opts.baseDir ?? pathMod.join(homedir(), ".gemini")).trim();
  const rel = pathMod.relative(baseDir, raw);

  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isWindowsAbsolutePath(rel) ||
    isPosixAbsolutePath(rel)
  ) {
    throw new Error(
      `agy acp --app-data-dir must be a relative path (received absolute path "${appDataDir}" outside base "${baseDir}")`,
    );
  }

  return rel;
}

/**
 * Rejects raw `npx` / `npx.cmd` invocations (known Windows quoting/zombie/cold-start hazard)
 * and unwraps Windows npm `.cmd` / `.bat` shims directly to `node <entrypoint.js>` whenever possible.
 */
export function resolveDirectExecutable(
  binPath: string,
  opts: { platform?: NodeJS.Platform; nodeExecPath?: string } = {},
): ResolvedCommand {
  const base = (binPath.split(/[\\/]/).pop() ?? basename(binPath)).toLowerCase();

  if (base === "npx" || base === "npx.cmd" || base === "npx.bat" || base === "npx.exe") {
    throw new Error(
      `Refusing to launch ACP provider via raw "${binPath}". Install the provider CLI locally and point directly to its executable or Node JS entrypoint.`,
    );
  }

  return unwrapWindowsCommandShim(binPath, opts);
}

/**
 * Builds an ACP launch config for Antigravity (`agy acp`) with optional isolated
 * `--app-data-dir` (strictly relative), `--gemini-dir`, and permission policy / arguments.
 *
 * Security invariant ([BE-P0-2]): NEVER unconditionally bakes CLI bypass flags
 * into shared `args`. Any CLI bypass flag is stored in `cliBypassArgs` and ONLY activated by
 * `AcpProviderAdapter` inside an isolated non-`L0` `bypass` worker pool.
 */
export function buildAgyAcpLaunchConfig(opts: AgyAcpLauncherOptions = {}): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "agy";
  const resolved = resolveDirectExecutable(rawBin);
  const rawArgs: string[] = [...resolved.argsPrefix, "acp"];

  if (opts.appDataDir) {
    const relAppData = normalizeAgyAppDataDir(opts.appDataDir, {
      baseDir: opts.geminiDir ? resolve(opts.geminiDir) : resolve(homedir(), ".gemini"),
    });
    rawArgs.push("--app-data-dir", relAppData);
  }
  if (opts.geminiDir) {
    rawArgs.push("--gemini-dir", resolve(opts.geminiDir));
  }
  const additionalReadDirs = normalizeAdditionalReadDirs(opts.additionalReadDirs, {
    onlyExisting: opts.ignoreMissingReadDirs === true,
  });
  for (const dir of additionalReadDirs) {
    rawArgs.push("--add-dir", dir);
  }
  if (opts.permissionArgs?.length) {
    rawArgs.push(...opts.permissionArgs);
  }
  if (opts.extraArgs?.length) {
    rawArgs.push(...opts.extraArgs);
  }
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const cliBypassArgs =
    extractedBypassArgs.length > 0 ? extractedBypassArgs : ["--dangerously-skip-permissions"];

  const effectiveGeminiDir = opts.geminiDir?.trim() || extractGeminiDirFromArgs(rawArgs);
  const providerWriteDirs = [
    effectiveGeminiDir ? resolve(effectiveGeminiDir) : resolve(homedir(), ".gemini"),
    resolve(homedir(), ".antigravity"),
  ];
  const providerReadDirs = [...new Set([...providerWriteDirs, ...additionalReadDirs])];

  const mergedExtraEnv =
    resolved.extraEnv || opts.extraEnv
      ? { ...(resolved.extraEnv ?? {}), ...(opts.extraEnv ?? {}) }
      : undefined;

  return {
    id: opts.id ?? "agy-acp",
    providerFamily: "agy",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_AGY_ENV_ALLOWLIST,
    extraEnv: mergedExtraEnv,
    sandboxAllowWriteDirs: providerWriteDirs,
    sandboxAllowReadDirs: providerReadDirs,
    sandboxAllowLocalBinding: true,
    sandboxAllowAllUnixSockets: true,
    sandboxAllowMachLookup: [...DEFAULT_AGY_SANDBOX_MACH_LOOKUP],
    ...(additionalReadDirs.length > 0 ? { additionalReadDirs } : {}),
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    cliBypassArgs,
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/** Alias for `buildAgyAcpLaunchConfig` supporting repeatable `--add-dir` mounting. */
export const createAgyAcpLauncherConfig = buildAgyAcpLaunchConfig;

/**
 * Returns true if `existingCodexConfig` is a JSON plain object string that already explicitly
 * configures `approvals_reviewer`.
 */
export function hasCodexApprovalsReviewerInConfigEnv(existingCodexConfig?: string): boolean {
  if (typeof existingCodexConfig !== "string" || !existingCodexConfig.trim()) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(existingCodexConfig);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, "approvals_reviewer")
    );
  } catch {
    return false;
  }
}

/**
 * Merges `{ approvals_reviewer: "user" }` into a Codex `CODEX_CONFIG` JSON object string
 * (preserving any other user-configured keys and respecting an explicit `approvals_reviewer`).
 * If `existingCodexConfig` is absent or invalid JSON / non-object, returns
 * `JSON.stringify({ approvals_reviewer: "user" })`.
 */
export function mergeCodexNonBypassConfigEnv(existingCodexConfig?: string): string {
  if (typeof existingCodexConfig === "string" && existingCodexConfig.trim()) {
    try {
      const parsed: unknown = JSON.parse(existingCodexConfig);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(obj, "approvals_reviewer")) {
          return JSON.stringify(obj);
        }
        return JSON.stringify({ ...obj, approvals_reviewer: "user" });
      }
    } catch {
      // Invalid JSON falls back to the safe default object
    }
  }
  return JSON.stringify({ approvals_reviewer: "user" });
}

/**
 * Builds an ACP launch config for Codex (`codex-acp`).
 * Note: `codex-acp` ignores `-c approvals_reviewer="user"` CLI flags and reads config
 * exclusively via `CODEX_CONFIG` JSON env and `INITIAL_AGENT_MODE`.
 */
export function buildCodexAcpLaunchConfig(
  opts: StandardAcpLauncherOptions = {},
): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "codex-acp";
  const resolved = resolveDirectExecutable(rawBin);
  const rawArgs = [...resolved.argsPrefix, ...(opts.extraArgs ?? [])];
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const codexHome = opts.extraEnv?.CODEX_HOME
    ? resolve(opts.extraEnv.CODEX_HOME)
    : resolve(homedir(), ".codex");
  const cliNonBypassEnv = hasCodexApprovalsReviewerInConfigEnv(opts.extraEnv?.CODEX_CONFIG)
    ? undefined
    : { CODEX_CONFIG: mergeCodexNonBypassConfigEnv(opts.extraEnv?.CODEX_CONFIG) };
  const baseAllowlist = opts.allowlistEnvKeys ?? DEFAULT_CODEX_ENV_ALLOWLIST;
  const allowlistEnvKeys = [...new Set([...baseAllowlist, "CODEX_CONFIG", "INITIAL_AGENT_MODE"])];
  return {
    id: opts.id ?? "codex-acp",
    providerFamily: "codex",
    command: resolved.command,
    args,
    allowlistEnvKeys,
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: [codexHome],
    sandboxAllowReadDirs: [codexHome],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    ...(cliNonBypassEnv ? { cliNonBypassEnv } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/**
 * Builds an ACP launch config for Claude Code (`claude-agent-acp`).
 */
export function buildClaudeAcpLaunchConfig(
  opts: StandardAcpLauncherOptions = {},
): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "claude-agent-acp";
  const resolved = resolveDirectExecutable(rawBin);
  const rawArgs = [...resolved.argsPrefix, ...(opts.extraArgs ?? [])];
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const claudeDir = opts.extraEnv?.CLAUDE_CONFIG_DIR
    ? resolve(opts.extraEnv.CLAUDE_CONFIG_DIR)
    : resolve(homedir(), ".claude");
  const claudeJson = resolve(homedir(), ".claude.json");
  const claudeSandboxPaths = [...new Set([claudeDir, claudeJson])];
  return {
    id: opts.id ?? "claude-acp",
    providerFamily: "claude",
    command: resolved.command,
    args,
    allowlistEnvKeys: [
      ...new Set([...(opts.allowlistEnvKeys ?? DEFAULT_CLAUDE_ENV_ALLOWLIST), "IS_SANDBOX"]),
    ],
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: claudeSandboxPaths,
    sandboxAllowReadDirs: claudeSandboxPaths,
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/**
 * Builds an ACP launch config for Gemini CLI (`gemini --acp`).
 *
 * Security invariant ([BE-P0-2]): strips any CLI bypass flags from shared `args` and isolates
 * them in `cliBypassArgs` so `L0` processes can never run with CLI bypass enabled.
 */
export function buildGeminiAcpLaunchConfig(
  opts: StandardAcpLauncherOptions = {},
): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "gemini";
  const resolved = resolveDirectExecutable(rawBin);
  const rawArgs = [...resolved.argsPrefix, "--acp", ...(opts.extraArgs ?? [])];
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const geminiDir = opts.extraEnv?.GEMINI_CLI_HOME
    ? resolve(opts.extraEnv.GEMINI_CLI_HOME)
    : resolve(homedir(), ".gemini");
  return {
    id: opts.id ?? "gemini-cli",
    providerFamily: "gemini",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_GEMINI_ENV_ALLOWLIST,
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: [geminiDir],
    sandboxAllowReadDirs: [geminiDir],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/**
 * Builds an ACP launch config for OpenCode (`opencode acp`).
 *
 * Security invariant ([BE-P0-2]): strips any CLI bypass flags from shared `args` and isolates
 * them in `cliBypassArgs` so `L0` processes can never run with CLI bypass enabled.
 */
export function buildOpenCodeAcpLaunchConfig(
  opts: StandardAcpLauncherOptions = {},
): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "opencode";
  const resolved = resolveDirectExecutable(rawBin);
  const rawArgs = [...resolved.argsPrefix, "acp", ...(opts.extraArgs ?? [])];
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const opencodeConfigDir = opts.extraEnv?.OPENCODE_CONFIG_DIR
    ? resolve(opts.extraEnv.OPENCODE_CONFIG_DIR)
    : resolve(homedir(), ".config", "opencode");
  const opencodeDataDir = resolve(homedir(), ".local", "share", "opencode");
  const sandboxAllowWriteDirs =
    opencodeConfigDir === opencodeDataDir
      ? [opencodeConfigDir]
      : [opencodeConfigDir, opencodeDataDir];
  return {
    id: opts.id ?? "opencode",
    providerFamily: "opencode",
    command: resolved.command,
    args,
    allowlistEnvKeys: [
      ...new Set([
        ...(opts.allowlistEnvKeys ?? DEFAULT_OPENCODE_ENV_ALLOWLIST),
        "OPENCODE_PERMISSION",
        "OPENCODE_CONFIG_CONTENT",
      ]),
    ],
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs,
    sandboxAllowReadDirs: [...sandboxAllowWriteDirs],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/**
 * Builds an ACP launch config for Nous's first-party embedded Pi 1.12 SDK server (`nous-pi-acp`).
 *
 * Security invariant ([BE-P0-2]): NEVER bakes `--bypass-permissions` into shared `args`.
 * It is stored strictly in `cliBypassArgs` and ONLY enabled inside an isolated non-`L0` `bypass` pool.
 */
export function buildPiAcpLaunchConfig(
  opts: PiAcpLauncherOptions = {},
): AcpServerLaunchConfig {
  const rawBin = opts.executable ?? "nous-pi-acp";
  const resolved = resolveDirectExecutable(rawBin);
  const piAgentDir = resolve(
    opts.piAgentDir ??
      opts.extraEnv?.PI_CODING_AGENT_DIR ??
      join(homedir(), ".nous", "providers", "pi"),
  );
  const rawArgs: string[] = [
    ...resolved.argsPrefix,
    "--agent-dir",
    piAgentDir,
    "--mcp-exposure",
    opts.piMcpExposure ?? "deferred",
  ];
  const directTools = (opts.piDirectMcpTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (directTools.length > 0) {
    rawArgs.push("--mcp-direct-tools", [...new Set(directTools)].join(","));
  }
  if (opts.extraArgs?.length) {
    rawArgs.push(...opts.extraArgs);
  }
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const cliBypassArgs =
    extractedBypassArgs.length > 0 ? extractedBypassArgs : ["--bypass-permissions"];

  return {
    id: opts.id ?? "pi-acp",
    providerFamily: "pi",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_PI_ENV_ALLOWLIST,
    extraEnv: {
      PI_SKIP_VERSION_CHECK: "1",
      ...(opts.extraEnv ?? {}),
      PI_CODING_AGENT_DIR: piAgentDir,
    },
    sandboxAllowWriteDirs: [piAgentDir],
    sandboxAllowReadDirs: [piAgentDir],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    cliBypassArgs,
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    ...(opts.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: opts.turnInactivityTimeoutMs }
      : {}),
    ...(opts.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: opts.backgroundTaskHeartbeatMaxMs }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

function extractAgentDirFromArgs(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--agent-dir" && i + 1 < args.length && args[i + 1]?.trim()) {
      return args[i + 1]!.trim();
    }
    if (arg.startsWith("--agent-dir=")) {
      const val = arg.slice("--agent-dir=".length).trim();
      if (val) return val;
    }
  }
  return undefined;
}

interface CustomProviderFallbacks {
  piAgentDir?: string;
  piMcpExposure?: PiMcpExposure;
  piDirectMcpTools?: string[];
  claudeConfigDir?: string;
  codexHome?: string;
}

function normalizeCustomProvider(
  cfg: AcpServerLaunchConfig | ProfileProviderConfig,
  fallbackPolicy?: AcpPermissionPolicy,
  fallbacks?: CustomProviderFallbacks,
): AcpServerLaunchConfig {
  // Resolve providerFamily BEFORE unwrapWindowsCommandShim so Windows `.cmd` unwrapping
  // into `node.exe <script.js>` never breaks provider detection.
  const providerFamily: AcpProviderFamily =
    (cfg as AcpServerLaunchConfig).providerFamily ?? detectProviderFamily(cfg.id, cfg.command);
  const resolved = resolveDirectExecutable(cfg.command);
  const rawArgs = [...resolved.argsPrefix, ...(cfg.args ?? [])];

  const maybeProfile = cfg as ProfileProviderConfig;
  const effectivePolicy = maybeProfile.acpPermissionPolicy ?? fallbackPolicy;
  const sandboxAllowWriteDirs: string[] = [
    ...((cfg as AcpServerLaunchConfig).sandboxAllowWriteDirs ?? []),
  ];
  const sandboxAllowReadDirs: string[] = [
    ...((cfg as AcpServerLaunchConfig).sandboxAllowReadDirs ?? []),
  ];
  const extraEnv: Record<string, string> = { ...(resolved.extraEnv ?? {}), ...(cfg.extraEnv ?? {}) };

  const pushUniqueDir = (list: string[], dir: string) => {
    const abs = resolve(dir);
    if (!list.includes(abs)) list.push(abs);
  };

  const isAgyProvider = providerFamily === "agy";
  const argGeminiDir = extractGeminiDirFromArgs(rawArgs);
  const effectiveGeminiDir = maybeProfile.geminiDir?.trim() || argGeminiDir;
  if (maybeProfile.appDataDir && !rawArgs.includes("--app-data-dir")) {
    const relAppData = normalizeAgyAppDataDir(maybeProfile.appDataDir, {
      baseDir: effectiveGeminiDir ? resolve(effectiveGeminiDir) : resolve(homedir(), ".gemini"),
    });
    rawArgs.push("--app-data-dir", relAppData);
  }
  if (maybeProfile.geminiDir) {
    const absGemini = resolve(maybeProfile.geminiDir);
    if (!rawArgs.includes("--gemini-dir") && !rawArgs.some((a) => a.startsWith("--gemini-dir="))) {
      rawArgs.push("--gemini-dir", absGemini);
    }
    pushUniqueDir(sandboxAllowWriteDirs, absGemini);
    pushUniqueDir(sandboxAllowReadDirs, absGemini);
  } else if (argGeminiDir) {
    const absGemini = resolve(argGeminiDir);
    pushUniqueDir(sandboxAllowWriteDirs, absGemini);
    pushUniqueDir(sandboxAllowReadDirs, absGemini);
  }
  if (isAgyProvider) {
    const absGemini = resolve(effectiveGeminiDir ?? join(homedir(), ".gemini"));
    const absAntigravity = resolve(homedir(), ".antigravity");
    pushUniqueDir(sandboxAllowWriteDirs, absGemini);
    pushUniqueDir(sandboxAllowReadDirs, absGemini);
    pushUniqueDir(sandboxAllowWriteDirs, absAntigravity);
    pushUniqueDir(sandboxAllowReadDirs, absAntigravity);
  }
  const isPiProvider = providerFamily === "pi";
  const isClaudeProvider = providerFamily === "claude";
  const isCodexProvider = providerFamily === "codex";
  const isGeminiProvider = providerFamily === "gemini";
  const isOpenCodeProvider = providerFamily === "opencode";
  if (isClaudeProvider) {
    if (!extraEnv.CLAUDE_CONFIG_DIR && fallbacks?.claudeConfigDir?.trim()) {
      extraEnv.CLAUDE_CONFIG_DIR = resolve(fallbacks.claudeConfigDir.trim());
    }
    const claudeDir = extraEnv.CLAUDE_CONFIG_DIR
      ? resolve(extraEnv.CLAUDE_CONFIG_DIR)
      : resolve(homedir(), ".claude");
    const claudeJson = resolve(homedir(), ".claude.json");
    pushUniqueDir(sandboxAllowWriteDirs, claudeDir);
    pushUniqueDir(sandboxAllowWriteDirs, claudeJson);
    pushUniqueDir(sandboxAllowReadDirs, claudeDir);
    pushUniqueDir(sandboxAllowReadDirs, claudeJson);
  }
  if (isCodexProvider) {
    if (!extraEnv.CODEX_HOME && fallbacks?.codexHome?.trim()) {
      extraEnv.CODEX_HOME = resolve(fallbacks.codexHome.trim());
    }
    const codexHome = extraEnv.CODEX_HOME
      ? resolve(extraEnv.CODEX_HOME)
      : resolve(homedir(), ".codex");
    pushUniqueDir(sandboxAllowWriteDirs, codexHome);
    pushUniqueDir(sandboxAllowReadDirs, codexHome);
  }
  if (isGeminiProvider) {
    const geminiHome = extraEnv.GEMINI_CLI_HOME
      ? resolve(extraEnv.GEMINI_CLI_HOME)
      : resolve(homedir(), ".gemini");
    pushUniqueDir(sandboxAllowWriteDirs, geminiHome);
    pushUniqueDir(sandboxAllowReadDirs, geminiHome);
  }
  if (isOpenCodeProvider) {
    const opencodeConfigDir = extraEnv.OPENCODE_CONFIG_DIR
      ? resolve(extraEnv.OPENCODE_CONFIG_DIR)
      : resolve(homedir(), ".config", "opencode");
    const opencodeDataDir = resolve(homedir(), ".local", "share", "opencode");
    pushUniqueDir(sandboxAllowWriteDirs, opencodeConfigDir);
    pushUniqueDir(sandboxAllowReadDirs, opencodeConfigDir);
    pushUniqueDir(sandboxAllowWriteDirs, opencodeDataDir);
    pushUniqueDir(sandboxAllowReadDirs, opencodeDataDir);
  }
  const explicitPiAgentDir = maybeProfile.piAgentDir?.trim();
  const effectivePiAgentDir =
    explicitPiAgentDir ||
    (isPiProvider
      ? extraEnv.PI_CODING_AGENT_DIR?.trim() ||
        extractAgentDirFromArgs(rawArgs) ||
        fallbacks?.piAgentDir?.trim()
      : undefined);
  if (effectivePiAgentDir) {
    const absPiDir = resolve(effectivePiAgentDir);
    if (explicitPiAgentDir) {
      // Explicit `piAgentDir` overrides any conflicting `--agent-dir` flag or `PI_CODING_AGENT_DIR`
      // so sandbox allowlist, argv, and env always agree 100%.
      const strippedArgs: string[] = [];
      for (let i = 0; i < rawArgs.length; i++) {
        const arg = rawArgs[i]!;
        if (arg === "--agent-dir") {
          if (i + 1 < rawArgs.length) i += 1;
          continue;
        }
        if (arg.startsWith("--agent-dir=")) {
          continue;
        }
        strippedArgs.push(arg);
      }
      rawArgs.length = 0;
      rawArgs.push(...strippedArgs, "--agent-dir", absPiDir);
      extraEnv.PI_CODING_AGENT_DIR = absPiDir;
    } else {
      if (!rawArgs.includes("--agent-dir") && !rawArgs.some((a) => a.startsWith("--agent-dir="))) {
        rawArgs.push("--agent-dir", absPiDir);
      }
      if (!extraEnv.PI_CODING_AGENT_DIR) {
        extraEnv.PI_CODING_AGENT_DIR = absPiDir;
      }
    }
    if (!sandboxAllowWriteDirs.includes(absPiDir)) {
      sandboxAllowWriteDirs.push(absPiDir);
    }
    if (!sandboxAllowReadDirs.includes(absPiDir)) {
      sandboxAllowReadDirs.push(absPiDir);
    }
  }
  if (isPiProvider) {
    if (!extraEnv.PI_SKIP_VERSION_CHECK) {
      extraEnv.PI_SKIP_VERSION_CHECK = "1";
    }
    const effectiveExposure = maybeProfile.piMcpExposure ?? fallbacks?.piMcpExposure;
    if (
      effectiveExposure &&
      !rawArgs.includes("--mcp-exposure") &&
      !rawArgs.some((a) => a.startsWith("--mcp-exposure="))
    ) {
      rawArgs.push("--mcp-exposure", effectiveExposure);
    }
    const directTools = (maybeProfile.piDirectMcpTools ?? fallbacks?.piDirectMcpTools ?? [])
      .map((t) => t.trim())
      .filter(Boolean);
    if (
      directTools.length > 0 &&
      !rawArgs.includes("--mcp-direct-tools") &&
      !rawArgs.some((a) => a.startsWith("--mcp-direct-tools="))
    ) {
      rawArgs.push("--mcp-direct-tools", [...new Set(directTools)].join(","));
    }
  }
  const additionalReadDirs = normalizeAdditionalReadDirs(
    maybeProfile.additionalReadDirs ?? (cfg as AcpServerLaunchConfig).additionalReadDirs,
  );
  if (isAgyProvider && additionalReadDirs.length > 0) {
    const existingAddDirs = new Set<string>();
    for (let i = 0; i < rawArgs.length; i++) {
      const arg = rawArgs[i]!;
      if (arg === "--add-dir" && i + 1 < rawArgs.length) {
        existingAddDirs.add(resolve(rawArgs[i + 1]!));
        i += 1;
      } else if (arg.startsWith("--add-dir=")) {
        const val = arg.slice("--add-dir=".length).trim();
        if (val) existingAddDirs.add(resolve(val));
      }
    }
    for (const dir of additionalReadDirs) {
      if (!existingAddDirs.has(dir)) {
        rawArgs.push("--add-dir", dir);
        existingAddDirs.add(dir);
      }
    }
  }
  const { cleanArgs: args, extractedBypassArgs } = stripCliBypassFlags(rawArgs);
  const existingCliBypass = (cfg as AcpServerLaunchConfig).cliBypassArgs ?? [];
  const mergedCliBypass = mergeCliBypassArgs(
    existingCliBypass,
    extractedBypassArgs,
    isAgyProvider
      ? ["--dangerously-skip-permissions"]
      : isPiProvider
        ? ["--bypass-permissions"]
        : undefined,
  );
  const existingCliNonBypass = (cfg as AcpServerLaunchConfig).cliNonBypassArgs ?? [];
  const mergedCliNonBypass = [...existingCliNonBypass];
  const existingCliNonBypassEnv = (cfg as AcpServerLaunchConfig).cliNonBypassEnv;
  const mergedCliNonBypassEnv: Record<string, string> = { ...(existingCliNonBypassEnv ?? {}) };
  if (
    isCodexProvider &&
    !hasCodexApprovalsReviewerInConfigEnv(extraEnv.CODEX_CONFIG) &&
    !hasCodexApprovalsReviewerInConfigEnv(mergedCliNonBypassEnv.CODEX_CONFIG)
  ) {
    mergedCliNonBypassEnv.CODEX_CONFIG = mergeCodexNonBypassConfigEnv(
      mergedCliNonBypassEnv.CODEX_CONFIG ?? extraEnv.CODEX_CONFIG,
    );
  }
  const hasCliNonBypassEnv = Object.keys(mergedCliNonBypassEnv).length > 0;
  let allowlistEnvKeys = cfg.allowlistEnvKeys ? [...cfg.allowlistEnvKeys] : undefined;
  const ensureAllowlistKeys = (keys: readonly string[]) => {
    if (!allowlistEnvKeys) {
      allowlistEnvKeys = [...keys];
    } else {
      for (const k of keys) {
        if (!allowlistEnvKeys.includes(k)) {
          allowlistEnvKeys.push(k);
        }
      }
    }
  };
  if (isCodexProvider) {
    ensureAllowlistKeys(["CODEX_CONFIG", "INITIAL_AGENT_MODE"]);
  } else if (isClaudeProvider) {
    ensureAllowlistKeys(["IS_SANDBOX"]);
  } else if (isOpenCodeProvider) {
    ensureAllowlistKeys(["OPENCODE_PERMISSION", "OPENCODE_CONFIG_CONTENT"]);
  } else if (hasCliNonBypassEnv && "CODEX_CONFIG" in mergedCliNonBypassEnv) {
    ensureAllowlistKeys(["CODEX_CONFIG"]);
  }

  for (const wDir of sandboxAllowWriteDirs) {
    pushUniqueDir(sandboxAllowReadDirs, wDir);
  }
  if (isAgyProvider) {
    for (const rDir of additionalReadDirs) {
      pushUniqueDir(sandboxAllowReadDirs, rDir);
    }
  }

  const cfgLaunch = cfg as AcpServerLaunchConfig;
  const sandboxAllowLocalBinding =
    cfgLaunch.sandboxAllowLocalBinding !== undefined
      ? cfgLaunch.sandboxAllowLocalBinding
      : isAgyProvider
        ? true
        : undefined;
  const sandboxAllowAllUnixSockets =
    cfgLaunch.sandboxAllowAllUnixSockets !== undefined
      ? cfgLaunch.sandboxAllowAllUnixSockets
      : isAgyProvider
        ? true
        : undefined;
  const sandboxAllowMachLookup =
    cfgLaunch.sandboxAllowMachLookup !== undefined
      ? [...cfgLaunch.sandboxAllowMachLookup]
      : isAgyProvider
        ? [...DEFAULT_AGY_SANDBOX_MACH_LOOKUP]
        : undefined;

  return {
    id: cfg.id,
    providerFamily,
    command: resolved.command,
    args,
    allowlistEnvKeys,
    ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
    ...(sandboxAllowWriteDirs.length > 0 ? { sandboxAllowWriteDirs } : {}),
    ...(sandboxAllowReadDirs.length > 0 ? { sandboxAllowReadDirs } : {}),
    ...(sandboxAllowLocalBinding !== undefined ? { sandboxAllowLocalBinding } : {}),
    ...(sandboxAllowAllUnixSockets !== undefined ? { sandboxAllowAllUnixSockets } : {}),
    ...(sandboxAllowMachLookup && sandboxAllowMachLookup.length > 0
      ? { sandboxAllowMachLookup }
      : {}),
    ...(additionalReadDirs.length > 0 ? { additionalReadDirs } : {}),
    ...(effectivePolicy ? { acpPermissionPolicy: effectivePolicy } : {}),
    ...(mergedCliBypass.length > 0 ? { cliBypassArgs: mergedCliBypass } : {}),
    ...(mergedCliNonBypass.length > 0 ? { cliNonBypassArgs: mergedCliNonBypass } : {}),
    ...(hasCliNonBypassEnv ? { cliNonBypassEnv: mergedCliNonBypassEnv } : {}),
    initializeTimeoutMs: cfg.initializeTimeoutMs,
    ...(cfg.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: cfg.setupRpcTimeoutMs } : {}),
    ...(cfg.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: cfg.setupRpcColdStartRetries }
      : {}),
    ...(cfg.turnInactivityTimeoutMs !== undefined
      ? { turnInactivityTimeoutMs: cfg.turnInactivityTimeoutMs }
      : {}),
    ...(cfg.backgroundTaskHeartbeatMaxMs !== undefined
      ? { backgroundTaskHeartbeatMaxMs: cfg.backgroundTaskHeartbeatMaxMs }
      : {}),
    ...((cfg as AcpServerLaunchConfig).backgroundTaskHeartbeatProbeMs !== undefined
      ? { backgroundTaskHeartbeatProbeMs: (cfg as AcpServerLaunchConfig).backgroundTaskHeartbeatProbeMs }
      : {}),
    idleTimeoutMs: cfg.idleTimeoutMs,
  };
}

/**
 * Discovers locally installed first-class ACP providers (`agy-acp`, `codex-acp`, `claude-acp`,
 * `pi-acp`) and merges them with explicit profile/custom providers
 * (custom providers override by `id`).
 */
export function discoverInstalledAcpProviders(
  opts: DiscoverAcpProvidersOptions = {},
): AcpServerLaunchConfig[] {
  const lookup = opts.lookupExecutable ?? findExecutableOnPath;
  const byId = new Map<string, AcpServerLaunchConfig>();

  const agyBin = lookup("agy", opts.extraBinDirs);
  if (agyBin) {
    byId.set(
      "agy-acp",
      buildAgyAcpLaunchConfig({
        executable: agyBin,
        appDataDir: opts.appDataDir,
        geminiDir: opts.geminiDir,
        additionalReadDirs: opts.additionalReadDirs,
        acpPermissionPolicy: opts.acpPermissionPolicy,
      }),
    );
  }

  const codexBin = lookup("codex-acp", opts.extraBinDirs);
  if (codexBin) {
    byId.set(
      "codex-acp",
      buildCodexAcpLaunchConfig({
        executable: codexBin,
        acpPermissionPolicy: opts.acpPermissionPolicy,
        ...(opts.codexHome ? { extraEnv: { CODEX_HOME: resolve(opts.codexHome) } } : {}),
      }),
    );
  }

  const claudeBin =
    lookup("claude-agent-acp", opts.extraBinDirs) ??
    lookup("claude-code-acp", opts.extraBinDirs);
  if (claudeBin) {
    byId.set(
      "claude-acp",
      buildClaudeAcpLaunchConfig({
        executable: claudeBin,
        acpPermissionPolicy: opts.acpPermissionPolicy,
        ...(opts.claudeConfigDir
          ? { extraEnv: { CLAUDE_CONFIG_DIR: resolve(opts.claudeConfigDir) } }
          : {}),
      }),
    );
  }

  const piBin =
    lookup("nous-pi-acp", opts.extraBinDirs) ??
    (!opts.lookupExecutable ? resolveBundledPiAcpBinary() : null);
  if (piBin) {
    byId.set(
      "pi-acp",
      buildPiAcpLaunchConfig({
        executable: piBin,
        piAgentDir: opts.piAgentDir,
        piMcpExposure: opts.piMcpExposure,
        piDirectMcpTools: opts.piDirectMcpTools,
        acpPermissionPolicy: opts.acpPermissionPolicy,
      }),
    );
  }

  for (const custom of opts.customProviders ?? []) {
    byId.set(
      custom.id,
      normalizeCustomProvider(custom, opts.acpPermissionPolicy, {
        piAgentDir: opts.piAgentDir,
        piMcpExposure: opts.piMcpExposure,
        piDirectMcpTools: opts.piDirectMcpTools,
        claudeConfigDir: opts.claudeConfigDir,
        codexHome: opts.codexHome,
      }),
    );
  }

  return [...byId.values()];
}
