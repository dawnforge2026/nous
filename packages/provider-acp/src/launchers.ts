import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, posix, resolve, win32 } from "node:path";
import { findExecutableOnPath, unwrapWindowsCommandShim } from "@nous/node-runtimes";
import type { AcpPermissionPolicy, ProfileProviderConfig } from "@nous/protocol";
import {
  mergeCliBypassArgs,
  stripCliBypassFlags,
  type AcpServerLaunchConfig,
} from "./acp-adapter.js";

export interface ResolvedCommand {
  command: string;
  argsPrefix: string[];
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
  idleTimeoutMs?: number;
}

export interface DiscoverAcpProvidersOptions {
  extraBinDirs?: string[];
  appDataDir?: string;
  geminiDir?: string;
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
const DEFAULT_CODEX_ENV_ALLOWLIST = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"];
const DEFAULT_CLAUDE_ENV_ALLOWLIST = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"];

function isWindowsAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function isPosixAbsolutePath(p: string): boolean {
  return p.startsWith("/");
}

/**
 * `agy acp` rejects absolute paths for `--app-data-dir` (`must not be absolute`).
 * - Relative paths are passed through verbatim.
 * - Absolute paths inside `baseDir` (`geminiDir` or `homedir()`) are converted to a safe relative path.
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
  const baseDir = (opts.baseDir ?? homedir()).trim();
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
      baseDir: opts.geminiDir ? resolve(opts.geminiDir) : homedir(),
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

  const providerWriteDirs = [
    opts.geminiDir ? resolve(opts.geminiDir) : resolve(homedir(), ".gemini"),
    resolve(homedir(), ".antigravity"),
  ];

  return {
    id: opts.id ?? "agy-acp",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_AGY_ENV_ALLOWLIST,
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: providerWriteDirs,
    ...(additionalReadDirs.length > 0 ? { additionalReadDirs } : {}),
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    cliBypassArgs,
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

/** Alias for `buildAgyAcpLaunchConfig` supporting repeatable `--add-dir` mounting. */
export const createAgyAcpLauncherConfig = buildAgyAcpLaunchConfig;

/**
 * Builds an ACP launch config for Codex (`codex-acp`).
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
  return {
    id: opts.id ?? "codex-acp",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_CODEX_ENV_ALLOWLIST,
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: [codexHome],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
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
  return {
    id: opts.id ?? "claude-acp",
    command: resolved.command,
    args,
    allowlistEnvKeys: opts.allowlistEnvKeys ?? DEFAULT_CLAUDE_ENV_ALLOWLIST,
    extraEnv: opts.extraEnv,
    sandboxAllowWriteDirs: [claudeDir],
    ...(opts.acpPermissionPolicy ? { acpPermissionPolicy: opts.acpPermissionPolicy } : {}),
    ...(extractedBypassArgs.length > 0 ? { cliBypassArgs: extractedBypassArgs } : {}),
    initializeTimeoutMs: opts.initializeTimeoutMs ?? 35_000,
    ...(opts.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: opts.setupRpcTimeoutMs } : {}),
    ...(opts.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: opts.setupRpcColdStartRetries }
      : {}),
    idleTimeoutMs: opts.idleTimeoutMs,
  };
}

function normalizeCustomProvider(
  cfg: AcpServerLaunchConfig | ProfileProviderConfig,
  fallbackPolicy?: AcpPermissionPolicy,
): AcpServerLaunchConfig {
  const resolved = resolveDirectExecutable(cfg.command);
  const rawArgs = [...resolved.argsPrefix, ...(cfg.args ?? [])];

  const maybeAgy = cfg as ProfileProviderConfig;
  const effectivePolicy = maybeAgy.acpPermissionPolicy ?? fallbackPolicy;
  const sandboxAllowWriteDirs: string[] = [
    ...((cfg as AcpServerLaunchConfig).sandboxAllowWriteDirs ?? []),
  ];
  if (maybeAgy.appDataDir && !rawArgs.includes("--app-data-dir")) {
    const relAppData = normalizeAgyAppDataDir(maybeAgy.appDataDir, {
      baseDir: maybeAgy.geminiDir ? resolve(maybeAgy.geminiDir) : homedir(),
    });
    rawArgs.push("--app-data-dir", relAppData);
  }
  if (maybeAgy.geminiDir) {
    const absGemini = resolve(maybeAgy.geminiDir);
    if (!rawArgs.includes("--gemini-dir")) {
      rawArgs.push("--gemini-dir", absGemini);
    }
    if (!sandboxAllowWriteDirs.includes(absGemini)) {
      sandboxAllowWriteDirs.push(absGemini);
    }
  }
  const cmdBase = (cfg.command.split(/[\\/]/).pop() ?? "").toLowerCase();
  const isAgyProvider =
    cfg.id === "agy-acp" || cmdBase === "agy" || cmdBase === "agy.exe" || cmdBase === "agy.cmd";
  const additionalReadDirs = normalizeAdditionalReadDirs(
    maybeAgy.additionalReadDirs ?? (cfg as AcpServerLaunchConfig).additionalReadDirs,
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
    isAgyProvider ? ["--dangerously-skip-permissions"] : undefined,
  );

  return {
    id: cfg.id,
    command: resolved.command,
    args,
    allowlistEnvKeys: cfg.allowlistEnvKeys,
    extraEnv: cfg.extraEnv,
    ...(sandboxAllowWriteDirs.length > 0 ? { sandboxAllowWriteDirs } : {}),
    ...(additionalReadDirs.length > 0 ? { additionalReadDirs } : {}),
    ...(effectivePolicy ? { acpPermissionPolicy: effectivePolicy } : {}),
    ...(mergedCliBypass.length > 0 ? { cliBypassArgs: mergedCliBypass } : {}),
    initializeTimeoutMs: cfg.initializeTimeoutMs,
    ...(cfg.setupRpcTimeoutMs !== undefined ? { setupRpcTimeoutMs: cfg.setupRpcTimeoutMs } : {}),
    ...(cfg.setupRpcColdStartRetries !== undefined
      ? { setupRpcColdStartRetries: cfg.setupRpcColdStartRetries }
      : {}),
    idleTimeoutMs: cfg.idleTimeoutMs,
  };
}

/**
 * Discovers locally installed standard ACP providers (`agy-acp`, `codex-acp`, `claude-acp`)
 * and merges them with explicit profile/custom providers (custom providers override by `id`).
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
      }),
    );
  }

  for (const custom of opts.customProviders ?? []) {
    byId.set(custom.id, normalizeCustomProvider(custom, opts.acpPermissionPolicy));
  }

  return [...byId.values()];
}
