import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, posix as pathPosix, resolve, win32 as pathWin32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DESKTOP_CUA_PASSWORD_REDACTED,
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaErrorCodeSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaHelperResponseSchema,
  DesktopCuaInputMonitorResultSchema,
  DesktopCuaPolicySchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaScriptResultSchema,
  DesktopCuaShutdownResultSchema,
  DesktopCuaSnapshotFilterSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaSnapshotResultSchema,
  DesktopCuaWindowsParamsSchema,
  DesktopCuaWindowsResultSchema,
  normalizeDesktopCuaAppId,
  type DesktopCuaA11yNode,
  type DesktopCuaActionParams,
  type DesktopCuaActionResult,
  type DesktopCuaAppRule,
  type DesktopCuaAppsParams,
  type DesktopCuaAppsResult,
  type DesktopCuaCapabilities,
  type DesktopCuaCapabilitiesParams,
  type DesktopCuaErrorCode,
  type DesktopCuaFlow,
  type DesktopCuaFlowCompileInput,
  type DesktopCuaFlowRunInput,
  type DesktopCuaFlowRunResult,
  type DesktopCuaFocusPolicy,
  type DesktopCuaHelperMethod,
  type DesktopCuaHelperRequest,
  type DesktopCuaOperation,
  type DesktopCuaPolicy,
  type DesktopCuaPolicyDecision,
  type DesktopCuaPreflightParams,
  type DesktopCuaPreflightResult,
  type DesktopCuaProvider,
  type DesktopCuaRect,
  type DesktopCuaScreenshotParams,
  type DesktopCuaScreenshotResult,
  type DesktopCuaScriptKeyframe,
  type DesktopCuaScriptParams,
  type DesktopCuaScriptResult,
  type DesktopCuaSensitiveCategory,
  type DesktopCuaSnapshotFilter,
  type DesktopCuaSnapshotParams,
  type DesktopCuaSnapshotResult,
  type DesktopCuaTreeDiff,
  type DesktopCuaVerifiedAppIdentity,
  type DesktopCuaWindowsParams,
  type DesktopCuaWindowsResult,
} from "@nous/protocol";
import { redactBrowserText } from "./browser-bridge.js";
import {
  DesktopCuaScriptExecutionError,
  runSandboxedDesktopCuaScript,
  sleepAbortable,
  type DesktopCuaScriptOpName,
} from "./desktop-cua-script-runner.js";
import {
  compileDesktopCuaFlow,
  DesktopCuaTrajectoryStore,
  type DesktopCuaTrajectoryEntry,
} from "./desktop-cua-flow-compiler.js";
import {
  executeDesktopCuaFlow,
  matchesFlowAppIdentity,
} from "./desktop-cua-flow-runner.js";
import {
  findExecutableOnPath,
  killProcessTree,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, "..", "..", "..");

export const DESKTOP_CUA_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const DESKTOP_CUA_DEFAULT_IDLE_EVICT_MS = 300_000;
export const DESKTOP_CUA_DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

const MAX_NDJSON_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_PROBE_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_TAIL_CHARS = 4096;
const SHUTDOWN_RPC_TIMEOUT_MS = 1500;
const SHUTDOWN_CLOSE_GRACE_MS = 400;
const CRASH_WINDOW_MS = 30_000;
const MAX_CONSECUTIVE_CRASHES = 3;
const WINDOW_CACHE_TTL_MS = 30_000;
const SOCKET_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Immutable local hard-denylist of password managers and OS credential/security prompts.
 * Cannot be overridden by Hub RPCs or `policy.allowlistApps` (AGENTS.md §4.5).
 */
export const HARD_DENYLIST_APP_IDS = Object.freeze([
  // macOS bundle IDs
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.apple.securityagent",
  "com.apple.coreauthui",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.bitwarden.desktop",
  "org.keepassxc.keepassxc",
  "com.dashlane.dashlanephonefinal",
  // Windows / cross-platform canonical executable basenames
  "credentialuibroker.exe",
  "consent.exe",
  "logonui.exe",
  "1password.exe",
  "bitwarden.exe",
  "keepass.exe",
  "keepassxc.exe",
  "dashlane.exe",
  // Linux password managers, keyrings & credential prompts
  "1password",
  "bitwarden",
  "keepass",
  "keepass2",
  "keepassxc",
  "seahorse",
  "org.gnome.seahorse",
  "org.gnome.seahorse.application",
  "gnome-keyring",
  "gnome-keyring-daemon",
  "kwalletmanager",
  "kwalletmanager5",
  "org.kde.kwalletmanager",
  "org.gnome.world.secrets",
  "gcr-prompter",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
] as const);

const HARD_DENYLIST_SET = new Set<string>(HARD_DENYLIST_APP_IDS);

const PASSWORD_MANAGER_EXACT_IDS = new Set<string>([
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.bitwarden.desktop",
  "org.keepassxc.keepassxc",
  "com.dashlane.dashlanephonefinal",
  "1password.exe",
  "bitwarden.exe",
  "keepass.exe",
  "keepassxc.exe",
  "dashlane.exe",
  "1password",
  "bitwarden",
  "keepass",
  "keepass2",
  "keepassxc",
  "seahorse",
  "org.gnome.seahorse",
  "org.gnome.seahorse.application",
  "gnome-keyring",
  "gnome-keyring-daemon",
  "kwalletmanager",
  "kwalletmanager5",
  "org.kde.kwalletmanager",
  "kwalletd5",
  "kwalletd6",
  "org.gnome.world.secrets",
]);

const PASSWORD_MANAGER_STEMS = new Set<string>([
  "1password",
  "1password-cli",
  "bitwarden",
  "bitwarden-desktop",
  "keepass",
  "keepass2",
  "keepassxc",
  "dashlane",
  "enpass",
  "buttercup",
  "seahorse",
  "gnome-keyring",
  "gnome-keyring-daemon",
  "kwalletmanager",
  "kwalletmanager5",
  "kwalletd5",
  "kwalletd6",
  "keychain access",
  "keychainaccess",
  "passwords",
]);

const PASSWORD_MANAGER_PREFIXES = [
  "com.1password.",
  "com.agilebits.onepassword",
  "com.bitwarden.",
  "org.keepassxc.",
  "org.gnome.seahorse",
  "org.gnome.world.secrets",
  "org.kde.kwallet",
  "com.dashlane.",
  "agilebits.1password",
  "8bitsolutionsllc.bitwarden",
] as const;

const SECURITY_AGENT_EXACT_IDS = new Set<string>([
  "com.apple.securityagent",
  "com.apple.coreauthui",
  "credentialuibroker.exe",
  "consent.exe",
  "logonui.exe",
  "gcr-prompter",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "polkit-mate-authentication-agent-1",
  "lxpolkit",
  "xfce-polkit",
  "pinentry",
  "pinentry-gtk-2",
  "pinentry-gnome3",
  "pinentry-qt",
  "ssh-askpass",
  "ksshaskpass",
]);

const SECURITY_AGENT_STEMS = new Set<string>([
  "credentialuibroker",
  "consent",
  "logonui",
  "securityagent",
  "coreauthui",
  "gcr-prompter",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "polkit-mate-authentication-agent-1",
  "lxpolkit",
  "xfce-polkit",
  "pinentry",
  "pinentry-gtk-2",
  "pinentry-gnome3",
  "pinentry-qt",
  "ssh-askpass",
  "ksshaskpass",
]);

const SYSTEM_SETTINGS_EXACT_IDS = new Set<string>([
  "com.apple.systempreferences",
  "com.apple.systemsettings",
  "systemsettings.exe",
  "control.exe",
  "gnome-control-center",
  "org.gnome.settings",
  "systemsettings",
  "systemsettings5",
  "org.kde.systemsettings",
  "xfce4-settings-manager",
  "nm-connection-editor",
]);

const SYSTEM_SETTINGS_STEMS = new Set<string>([
  "systemsettings",
  "systemsettings5",
  "system settings",
  "system preferences",
  "systempreferences",
  "control",
  "gnome-control-center",
  "xfce4-settings-manager",
  "nm-connection-editor",
]);

const SYSTEM_SETTINGS_PREFIXES = ["windows.immersivecontrolpanel"] as const;

const TERMINAL_EXACT_IDS = new Set<string>([
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp-stable",
  "dev.warp.warp",
  "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty",
  "com.github.wez.wezterm",
  "io.alacritty",
  "org.alacritty",
  "co.zeit.hyper",
  "windowsterminal.exe",
  "wt.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "gnome-terminal",
  "gnome-terminal-server",
  "org.gnome.terminal",
  "org.gnome.console",
  "kgx",
  "konsole",
  "org.kde.konsole",
  "xfce4-terminal",
  "mate-terminal",
  "tilix",
  "terminator",
  "xterm",
]);

const TERMINAL_STEMS = new Set<string>([
  "terminal",
  "iterm2",
  "iterm",
  "warp",
  "ghostty",
  "kitty",
  "wezterm",
  "wezterm-gui",
  "alacritty",
  "windowsterminal",
  "wt",
  "cmd",
  "powershell",
  "pwsh",
  "conhost",
  "openconsole",
  "gnome-terminal",
  "gnome-terminal-server",
  "kgx",
  "konsole",
  "xfce4-terminal",
  "mate-terminal",
  "tilix",
  "terminator",
  "xterm",
  "uxterm",
  "urxvt",
  "foot",
]);

const TERMINAL_PREFIXES = ["microsoft.windowsterminal"] as const;

const BROWSER_EXACT_IDS = new Set<string>([
  "com.apple.safari",
  "com.google.chrome",
  "com.google.chrome.canary",
  "com.google.chrome.beta",
  "org.chromium.chromium",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "company.thebrowser.browser",
  "com.brave.browser",
  "com.operasoftware.opera",
  "com.vivaldi.vivaldi",
  "chrome.exe",
  "msedge.exe",
  "firefox.exe",
  "arc.exe",
  "brave.exe",
  "chromium.exe",
  "opera.exe",
  "vivaldi.exe",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "firefox",
  "firefox-esr",
  "brave-browser",
  "microsoft-edge",
]);

const BROWSER_STEMS = new Set<string>([
  "safari",
  "chrome",
  "google chrome",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "msedge",
  "microsoft edge",
  "microsoft-edge",
  "firefox",
  "firefox-esr",
  "arc",
  "brave",
  "brave browser",
  "brave-browser",
  "opera",
  "vivaldi",
  "vivaldi-bin",
]);

const IM_MAIL_EXACT_IDS = new Set<string>([
  "com.apple.mail",
  "com.apple.mobilesms",
  "com.microsoft.outlook",
  "com.tinyspeck.slackmacgap",
  "com.electron.lark",
  "com.bytedance.lark",
  "com.larksuite.lark",
  "com.feishu.feishu",
  "com.tencent.xinwechat",
  "ru.keepcoder.telegram",
  "org.telegram.desktop",
  "com.hnc.discord",
  "org.mozilla.thunderbird",
  "mail.exe",
  "outlook.exe",
  "olk.exe",
  "hxmail.exe",
  "slack.exe",
  "feishu.exe",
  "lark.exe",
  "wechat.exe",
  "weixin.exe",
  "telegram.exe",
  "discord.exe",
  "messages.exe",
  "thunderbird.exe",
  "thunderbird",
  "evolution",
  "geary",
  "slack",
  "telegram-desktop",
  "discord",
  "signal-desktop",
  "element-desktop",
]);

const IM_MAIL_STEMS = new Set<string>([
  "mail",
  "messages",
  "outlook",
  "olk",
  "hxmail",
  "slack",
  "feishu",
  "lark",
  "wechat",
  "weixin",
  "telegram",
  "telegram-desktop",
  "discord",
  "thunderbird",
  "evolution",
  "geary",
  "signal-desktop",
  "element-desktop",
]);

const IM_MAIL_PREFIXES = [
  "microsoft.outlookforwindows",
  "microsoft.windowscommunicationsapps",
] as const;

const JSONRPC_CODE_TO_ERROR_CODE = new Map<number, DesktopCuaErrorCode>(
  (Object.entries(DESKTOP_CUA_JSONRPC_ERROR_CODES) as Array<[DesktopCuaErrorCode, number]>).map(
    ([errorCode, rpcCode]) => [rpcCode, errorCode],
  ),
);

const PASSWORD_ROLE_RE = /(?:^|[_.\-\s])(password|secure_?text_?field|axsecuretextfield)(?:$|[_.\-\s])/i;

export type DesktopCuaAppRuleInput = Omit<DesktopCuaAppRule, "allowWrite"> & {
  allowWrite?: boolean;
};
export type DesktopCuaPolicyInput = Partial<Omit<DesktopCuaPolicy, "allowlistApps">> & {
  allowlistApps?: DesktopCuaAppRuleInput[];
};
export type DesktopCuaWindowsInput = Partial<DesktopCuaWindowsParams>;
export type DesktopCuaSnapshotInput = Pick<DesktopCuaSnapshotParams, "windowId"> &
  Partial<Omit<DesktopCuaSnapshotParams, "windowId">>;
export type DesktopCuaScreenshotInput = Pick<DesktopCuaScreenshotParams, "windowId"> &
  Partial<Omit<DesktopCuaScreenshotParams, "windowId">>;
export type DesktopCuaScriptInput = Pick<DesktopCuaScriptParams, "windowId" | "script"> &
  Partial<Omit<DesktopCuaScriptParams, "windowId" | "script">>;

export class DesktopCuaError extends Error {
  public readonly code: DesktopCuaErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly retryable?: boolean;

  constructor(
    code: DesktopCuaErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "DesktopCuaError";
    this.code = code;
    this.details = details;
    if (typeof details?.retryable === "boolean") {
      this.retryable = details.retryable;
    }
  }
}

export interface DesktopCuaPolicyEvaluation {
  allowed: boolean;
  reason?: DesktopCuaErrorCode;
  policyDecision: DesktopCuaPolicyDecision;
  denyAllowSession: boolean;
  sensitiveCategory: DesktopCuaSensitiveCategory;
  matchedRule?: DesktopCuaAppRule;
}

export interface ResolveDesktopCuaHelperOptions {
  explicitPath?: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
  repoRootDir?: string;
  extraBinDirs?: string[];
  exists?: (candidate: string) => boolean;
  lookupOnPath?: (name: string, extraDirs?: string[]) => string | null;
}

export interface DesktopCuaHelperCommand {
  command: string;
  args?: string[];
  socketPath?: string;
  socketToken?: string;
}

export interface ProbeDesktopCuaCapabilitiesOptions {
  helperPath?: string | null;
  helperCommand?: DesktopCuaHelperCommand;
  platform?: NodeJS.Platform;
  extraBinDirs?: string[];
  timeoutMs?: number;
  /** Override for `/usr/bin/open` when testing macOS LaunchServices `.app` bundle invocation. */
  macOsOpenCommand?: string;
}

export interface DesktopCuaBridgeOptions {
  policy?: Partial<DesktopCuaPolicyInput>;
  helperPath?: string | null;
  helperCommand?: DesktopCuaHelperCommand;
  idleEvictMs?: number;
  requestTimeoutMs?: number;
  platform?: NodeJS.Platform;
  profileRootDir?: string;
  extraBinDirs?: string[];
  /** Override for `/usr/bin/open` when testing macOS LaunchServices `.app` bundle invocation. */
  macOsOpenCommand?: string;
}

export interface MacOsLaunchServicesSpec {
  command: string;
  args: string[];
  appBundlePath: string;
}

interface VerifiedIdentityTokens {
  fullIds: string[];
  basenames: string[];
  stems: string[];
  packageFamilyNames: string[];
}

interface CachedWindowEntry {
  windowId: string;
  app: DesktopCuaVerifiedAppIdentity;
  title: string;
  focused?: boolean;
  updatedAt: number;
}

interface PinnedProcessIdentity {
  windowId: string;
  pid: number;
  processStartTimeMs?: number;
  normalizedAppId: string;
}

interface DesktopCuaSemanticMatch {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  bounds?: DesktopCuaRect;
  enabled?: boolean;
  focused?: boolean;
}

interface DesktopCuaSemanticQuery {
  role?: string;
  name?: string;
  nameContains?: string;
  descriptionContains?: string;
  interactiveOnly?: boolean;
  maxDepth?: number;
  limit?: number;
}

interface PendingRpc {
  method: DesktopCuaHelperMethod;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  daemonId: number;
}

interface ActiveDaemon {
  id: number;
  transportKind: "stdio" | "socket";
  launchViaOpen: boolean;
  child: ChildProcess | null;
  pid: number | null;
  socket: Socket | null;
  socketPath: string | null;
  cleanupSocketPath: boolean;
  cleanupSocketDir: string | null;
  writer: NodeJS.WritableStream;
  closePromise: Promise<void>;
  transportClosed: boolean;
  closed: boolean;
  intentionalShutdown: boolean;
  stopPromise: Promise<void> | null;
  lineBuffer: string;
  stderrTail: string;
}

const MAX_POSIX_SOCKET_PATH_BYTES = 96;
const MAX_ERROR_STDERR_BYTES = 512;

/**
 * Detects whether a binary path resides inside a macOS `.app` bundle
 * (`<...>/<Name>.app/Contents/MacOS/<binary>`) and returns the `.app` bundle path.
 * Returns `null` for bare executables or non-bundle paths.
 */
export function extractMacOsAppBundlePath(binaryPath: string): string | null {
  const trimmed = binaryPath.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const macOsDir = pathPosix.dirname(normalized);
  if (pathPosix.basename(macOsDir) !== "MacOS") return null;
  const contentsDir = pathPosix.dirname(macOsDir);
  if (pathPosix.basename(contentsDir) !== "Contents") return null;
  const bundleDir = pathPosix.dirname(contentsDir);
  const bundleName = pathPosix.basename(bundleDir);
  if (!bundleName.endsWith(".app") || bundleName.length <= 4) return null;
  return bundleDir;
}

/**
 * Builds the macOS LaunchServices launch specification (`/usr/bin/open -g -n -a <appBundlePath> --args ...`)
 * so macOS TCC attributes Accessibility & Screen Recording permissions to the `.app` bundle
 * (`dev.nous.cua-helper`) instead of the spawning parent `node` process.
 */
export function buildMacOsLaunchServicesSpec(opts: {
  appBundlePath: string;
  socketPath: string;
  socketToken: string;
  parentPid?: number;
  openBinaryPath?: string;
  extraArgs?: readonly string[];
}): MacOsLaunchServicesSpec {
  const appArgs: string[] = opts.extraArgs ? [...opts.extraArgs] : [];
  const hasFlag = (flag: string): boolean =>
    appArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (!hasFlag("--socket")) {
    appArgs.push("--socket", opts.socketPath);
  }
  if (!hasFlag("--token")) {
    appArgs.push("--token", opts.socketToken);
  }
  if (opts.parentPid && opts.parentPid > 0 && !hasFlag("--parent-pid")) {
    appArgs.push("--parent-pid", String(opts.parentPid));
  }
  return {
    command: opts.openBinaryPath?.trim() || "/usr/bin/open",
    args: ["-g", "-n", "-a", opts.appBundlePath, "--args", ...appArgs],
    appBundlePath: opts.appBundlePath,
  };
}

function resolveManagedAppBundleSocket(
  profileRootDir: string | undefined,
  platform: NodeJS.Platform,
  tag: string,
): { socketPath: string; cleanupSocketDir: string | null } {
  if (profileRootDir) {
    const baseSocket = resolveProfileDesktopCuaSocketPath(profileRootDir, { platform });
    const baseDir = dirname(baseSocket);
    const taggedCandidate = pathPosix.join(baseDir, `cua-${tag}.sock`);
    if (Buffer.byteLength(taggedCandidate, "utf8") <= MAX_POSIX_SOCKET_PATH_BYTES) {
      return { socketPath: taggedCandidate, cleanupSocketDir: null };
    }
  }
  const digest = createHash("sha256")
    .update(`${profileRootDir ?? "ephemeral"}::${process.pid}::${tag}`)
    .digest("hex")
    .slice(0, 12);
  const ephemeralDir = pathPosix.join("/tmp", `nous-cua-${digest}`);
  return {
    socketPath: pathPosix.join(ephemeralDir, "cua.sock"),
    cleanupSocketDir: ephemeralDir,
  };
}

function cleanupEmptyManagedTmpSocketDir(socketPath: string): void {
  const dir = dirname(socketPath);
  if (/^\/tmp\/nous-cua-[a-f0-9]{12}$/.test(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      // Ignore if non-empty (another daemon using the same fallback dir) or already removed
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Returns the isolated per-profile Unix socket path under `<profileRootDir>/run/desktop-cua.sock`.
 * On POSIX (where macOS `sockaddr_un.sun_path` is strictly capped at 104 bytes), falls back to a
 * short deterministic per-profile path `/tmp/nous-cua-<sha256_12>/cua.sock` whenever the
 * candidate exceeds 96 UTF-8 bytes, preserving strict `work`/`home` profile isolation.
 */
export function resolveProfileDesktopCuaSocketPath(
  profileRootDir: string,
  opts: { platform?: NodeJS.Platform } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const normalizedRoot = resolve(profileRootDir);
  const candidate = resolve(normalizedRoot, "run", "desktop-cua.sock");
  if (platform !== "win32" && Buffer.byteLength(candidate, "utf8") > MAX_POSIX_SOCKET_PATH_BYTES) {
    const digest = createHash("sha256").update(normalizedRoot).digest("hex").slice(0, 12);
    return pathPosix.join("/tmp", `nous-cua-${digest}`, "cua.sock");
  }
  return candidate;
}

function formatStderrDiagnostic(rawStderr: string, sensitiveToken?: string): string {
  const trimmed = rawStderr.trim();
  if (!trimmed) return "";
  const buf = Buffer.from(trimmed, "utf8");
  const tail =
    buf.length > MAX_ERROR_STDERR_BYTES
      ? buf.subarray(buf.length - MAX_ERROR_STDERR_BYTES).toString("utf8")
      : trimmed;
  const sanitized = scrubSensitiveString(tail, sensitiveToken).trim();
  return sanitized ? ` (stderr: ${sanitized})` : "";
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

function defaultProviderForPlatform(platform: NodeJS.Platform): DesktopCuaProvider {
  if (platform === "darwin") return "macos-ax";
  if (platform === "win32") return "windows-uia";
  if (platform === "linux") return "linux-atspi";
  return "none";
}

function extractNormalizedBasename(normalizedPathOrId: string): string {
  const idx = normalizedPathOrId.lastIndexOf("/");
  return idx >= 0 ? normalizedPathOrId.slice(idx + 1) : normalizedPathOrId;
}

function stripExeOrDesktopSuffix(name: string): string {
  if (name.endsWith(".exe")) return name.slice(0, -4);
  if (name.endsWith(".desktop")) return name.slice(0, -8);
  return name;
}

/**
 * Extracts normalized tokens strictly from OS-verified app identity fields
 * (`appId`, `bundleId`, `executablePath`, `packageFamilyName`) — NEVER from mutable window titles.
 */
function extractVerifiedIdentityTokens(app: DesktopCuaVerifiedAppIdentity): VerifiedIdentityTokens {
  const fullSet = new Set<string>();
  const baseSet = new Set<string>();
  const stemSet = new Set<string>();
  const familySet = new Set<string>();

  const pushPathOrId = (raw: string | undefined, extractBase: boolean): void => {
    if (!raw) return;
    const norm = normalizeDesktopCuaAppId(raw);
    if (!norm) return;
    fullSet.add(norm);
    const stripped = stripExeOrDesktopSuffix(norm);
    if (stripped && stripped !== norm) {
      fullSet.add(stripped);
    }
    if (extractBase || norm.includes("/") || norm.endsWith(".exe") || norm.endsWith(".desktop")) {
      const base = extractNormalizedBasename(norm);
      if (base) {
        baseSet.add(base);
        stemSet.add(stripExeOrDesktopSuffix(base));
      }
    }
  };

  pushPathOrId(app.appId, false);
  pushPathOrId(app.bundleId, false);
  pushPathOrId(app.executablePath, true);

  if (app.packageFamilyName) {
    const normFamily = normalizeDesktopCuaAppId(app.packageFamilyName);
    if (normFamily) {
      fullSet.add(normFamily);
      familySet.add(normFamily);
      const underscoreIdx = normFamily.indexOf("_");
      if (underscoreIdx > 0) {
        familySet.add(normFamily.slice(0, underscoreIdx));
      }
    }
  }

  return {
    fullIds: [...fullSet],
    basenames: [...baseSet],
    stems: [...stemSet],
    packageFamilyNames: [...familySet],
  };
}

function matchesCategoryTokens(
  tokens: VerifiedIdentityTokens,
  exactIds: Set<string>,
  stems: Set<string>,
  prefixes: readonly string[] = [],
): boolean {
  for (const id of tokens.fullIds) {
    if (exactIds.has(id)) return true;
    for (const prefix of prefixes) {
      if (id.startsWith(prefix)) return true;
    }
  }
  for (const base of tokens.basenames) {
    if (exactIds.has(base)) return true;
  }
  for (const stem of tokens.stems) {
    if (stems.has(stem)) return true;
  }
  for (const fam of tokens.packageFamilyNames) {
    if (exactIds.has(fam) || stems.has(fam)) return true;
    for (const prefix of prefixes) {
      if (fam.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * Classifies an OS-verified application into its security sensitivity category.
 * Always inspects verified identity fields first (never trusts a spoofed `"none"` label
 * or mutable window titles).
 */
export function classifySensitiveDesktopApp(
  app: DesktopCuaVerifiedAppIdentity,
): DesktopCuaSensitiveCategory {
  const tokens = extractVerifiedIdentityTokens(app);

  if (matchesCategoryTokens(tokens, PASSWORD_MANAGER_EXACT_IDS, PASSWORD_MANAGER_STEMS, PASSWORD_MANAGER_PREFIXES)) {
    return "password_manager";
  }
  if (matchesCategoryTokens(tokens, SECURITY_AGENT_EXACT_IDS, SECURITY_AGENT_STEMS)) {
    return "security_agent";
  }
  if (matchesCategoryTokens(tokens, SYSTEM_SETTINGS_EXACT_IDS, SYSTEM_SETTINGS_STEMS, SYSTEM_SETTINGS_PREFIXES)) {
    return "system_settings";
  }
  if (matchesCategoryTokens(tokens, TERMINAL_EXACT_IDS, TERMINAL_STEMS, TERMINAL_PREFIXES)) {
    return "terminal";
  }
  if (matchesCategoryTokens(tokens, BROWSER_EXACT_IDS, BROWSER_STEMS)) {
    return "browser";
  }
  if (matchesCategoryTokens(tokens, IM_MAIL_EXACT_IDS, IM_MAIL_STEMS, IM_MAIL_PREFIXES)) {
    return "im_mail";
  }
  if (app.sensitiveCategory && app.sensitiveCategory !== "none") {
    return app.sensitiveCategory;
  }
  return "none";
}

/**
 * Returns `true` if the verified app matches the immutable hard-denylist of password managers
 * and OS security/credential agents. Strictly matches verified `appId`, `bundleId`,
 * canonical `executablePath` basename, and `packageFamilyName` (NEVER window title).
 */
export function isHardDenylistedApp(app: DesktopCuaVerifiedAppIdentity): boolean {
  const tokens = extractVerifiedIdentityTokens(app);

  for (const id of tokens.fullIds) {
    if (HARD_DENYLIST_SET.has(id)) return true;
  }
  for (const base of tokens.basenames) {
    if (HARD_DENYLIST_SET.has(base)) return true;
    if (HARD_DENYLIST_SET.has(`${base}.exe`)) return true;
  }
  for (const stem of tokens.stems) {
    if (PASSWORD_MANAGER_STEMS.has(stem) || SECURITY_AGENT_STEMS.has(stem)) return true;
  }
  for (const fam of tokens.packageFamilyNames) {
    if (HARD_DENYLIST_SET.has(fam)) return true;
  }

  const category = classifySensitiveDesktopApp(app);
  return category === "password_manager" || category === "security_agent";
}

function matchesPolicyDenylist(denylistApps: readonly string[], app: DesktopCuaVerifiedAppIdentity): boolean {
  if (denylistApps.length === 0) return false;
  const tokens = extractVerifiedIdentityTokens(app);
  const candidateSet = new Set<string>([
    ...tokens.fullIds,
    ...tokens.basenames,
    ...tokens.packageFamilyNames,
  ]);

  for (const rawEntry of denylistApps) {
    const normEntry = normalizeDesktopCuaAppId(rawEntry);
    if (!normEntry) continue;
    if (candidateSet.has(normEntry)) return true;
  }
  return false;
}

function findMatchingAllowlistRule(
  allowlistApps: readonly DesktopCuaAppRule[],
  app: DesktopCuaVerifiedAppIdentity,
): DesktopCuaAppRule | undefined {
  if (allowlistApps.length === 0) return undefined;

  const exactVerifiedIds = new Set<string>();
  const addId = (val: string | undefined): void => {
    if (!val) return;
    const norm = normalizeDesktopCuaAppId(val);
    if (norm) exactVerifiedIds.add(norm);
  };
  addId(app.appId);
  addId(app.bundleId);
  addId(app.executablePath);
  addId(app.packageFamilyName);

  for (const rule of allowlistApps) {
    const normRuleId = normalizeDesktopCuaAppId(rule.appId);
    if (!normRuleId || normRuleId.includes("*")) continue;
    if (!exactVerifiedIds.has(normRuleId)) continue;

    if (rule.teamId && rule.teamId.trim().length > 0) {
      if (app.codeSignValid === false) continue;
      if (app.signingTeamId?.trim() !== rule.teamId.trim()) continue;
    }

    return rule;
  }

  return undefined;
}

/**
 * Built-in safe app identifiers for Nous Desktop Cockpit itself so launching/focusing
 * Nous works smoothly at L1 without unnecessary L2 approval friction (still respects
 * `policy.enabled === false` and explicit `policy.denylistApps`).
 */
export const DEFAULT_SAFE_NOUS_SELF_APP_IDS = Object.freeze([
  "dev.nous.cockpit",
  "nous",
  "nous.app",
  "nous.exe",
] as const);

const DEFAULT_SAFE_NOUS_SELF_APP_SET = new Set<string>(DEFAULT_SAFE_NOUS_SELF_APP_IDS);

/**
 * Returns `true` when the OS-verified application identity refers to Nous Desktop Cockpit itself
 * (`dev.nous.cockpit`, `Nous`, `Nous.app`, `Nous.exe`).
 */
export function isDefaultSafeNousSelfApp(app: DesktopCuaVerifiedAppIdentity): boolean {
  const tokens = extractVerifiedIdentityTokens(app);
  for (const id of tokens.fullIds) {
    if (DEFAULT_SAFE_NOUS_SELF_APP_SET.has(id)) return true;
  }
  for (const base of tokens.basenames) {
    if (DEFAULT_SAFE_NOUS_SELF_APP_SET.has(base)) return true;
  }
  for (const stem of tokens.stems) {
    if (DEFAULT_SAFE_NOUS_SELF_APP_SET.has(stem)) return true;
  }
  return false;
}

/**
 * Local Node-side defense-in-depth policy evaluator.
 * Enforces `enabled`, immutable hard-denylist, user `denylistApps`, verified `allowlistApps`
 * (including `teamId` code-signing verification), and strict L2 gating for non-allowlisted apps.
 */
export function evaluateDesktopCuaPolicy(
  policy: DesktopCuaPolicy,
  app: DesktopCuaVerifiedAppIdentity,
  operation: DesktopCuaOperation,
): DesktopCuaPolicyEvaluation {
  const sensitiveCategory = classifySensitiveDesktopApp(app);

  if (!policy.enabled) {
    return {
      allowed: false,
      reason: "DESKTOP_CUA_DISABLED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  if (isHardDenylistedApp(app) || matchesPolicyDenylist(policy.denylistApps, app)) {
    return {
      allowed: false,
      reason: "APP_DENYLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  if (isDefaultSafeNousSelfApp(app)) {
    return {
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      sensitiveCategory,
    };
  }

  const matchedRule = findMatchingAllowlistRule(policy.allowlistApps, app);
  if (matchedRule) {
    if (operation === "read" || operation === "screenshot") {
      return {
        allowed: true,
        policyDecision: "allow_l1",
        denyAllowSession: false,
        sensitiveCategory,
        matchedRule,
      };
    }

    if (matchedRule.allowWrite) {
      return {
        allowed: true,
        policyDecision: "allow_l1",
        denyAllowSession: false,
        sensitiveCategory,
        matchedRule,
      };
    }

    return {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: sensitiveCategory !== "none",
      sensitiveCategory,
      matchedRule,
    };
  }

  if (policy.mode === "allowlist_only" && !policy.allowUnlistedApps) {
    return {
      allowed: false,
      reason: "APP_NOT_ALLOWLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  return {
    allowed: true,
    policyDecision: "require_l2",
    denyAllowSession: true,
    sensitiveCategory,
  };
}

function enrichAppIdentity(app: DesktopCuaVerifiedAppIdentity): DesktopCuaVerifiedAppIdentity {
  return {
    ...app,
    sensitiveCategory: classifySensitiveDesktopApp(app),
  };
}

/**
 * Merges cached `signingTeamId` into a fresh `snapshot`/`screenshot` app identity ONLY when
 * both records strictly match the same OS process (`pid`, `processStartTimeMs`, `appId`,
 * `bundleId`, `executablePath`) and `codeSignValid !== false`.
 */
function mergeVerifiedSameProcessIdentity(
  cachedApp: DesktopCuaVerifiedAppIdentity,
  freshApp: DesktopCuaVerifiedAppIdentity,
): DesktopCuaVerifiedAppIdentity {
  if (
    freshApp.signingTeamId !== undefined ||
    cachedApp.signingTeamId === undefined ||
    freshApp.codeSignValid === false
  ) {
    return freshApp;
  }

  const sameAppId =
    normalizeDesktopCuaAppId(freshApp.appId) === normalizeDesktopCuaAppId(cachedApp.appId);
  const samePid = freshApp.pid === cachedApp.pid;
  const sameStartTime =
    freshApp.processStartTimeMs === undefined ||
    cachedApp.processStartTimeMs === undefined ||
    freshApp.processStartTimeMs === cachedApp.processStartTimeMs;
  const sameBundle =
    freshApp.bundleId === undefined ||
    cachedApp.bundleId === undefined ||
    normalizeDesktopCuaAppId(freshApp.bundleId) === normalizeDesktopCuaAppId(cachedApp.bundleId);
  const sameExe =
    freshApp.executablePath === undefined ||
    cachedApp.executablePath === undefined ||
    normalizeDesktopCuaAppId(freshApp.executablePath) ===
      normalizeDesktopCuaAppId(cachedApp.executablePath);

  if (sameAppId && samePid && sameStartTime && sameBundle && sameExe) {
    return {
      ...freshApp,
      signingTeamId: cachedApp.signingTeamId,
    };
  }

  return freshApp;
}

function isPasswordNode(node: DesktopCuaA11yNode): boolean {
  return node.isPassword === true || PASSWORD_ROLE_RE.test(node.role);
}

function scrubNodeList(
  nodes: readonly DesktopCuaA11yNode[],
  passwordRefs: Set<string>,
  counters: { passwordCount: number },
): DesktopCuaA11yNode[] {
  return nodes.map((node) => {
    const password = isPasswordNode(node);
    const next: DesktopCuaA11yNode = {
      ...node,
      ...(node.name !== undefined ? { name: redactBrowserText(node.name) } : {}),
      ...(node.description !== undefined ? { description: redactBrowserText(node.description) } : {}),
    };

    if (password) {
      passwordRefs.add(node.ref);
      counters.passwordCount += 1;
      next.isPassword = true;
      next.value = DESKTOP_CUA_PASSWORD_REDACTED;
    } else if (node.value !== undefined) {
      next.value = redactBrowserText(node.value);
    }

    if (node.children) {
      next.children = scrubNodeList(node.children, passwordRefs, counters);
    }
    return next;
  });
}

function scrubDiff(
  diff: DesktopCuaTreeDiff,
  passwordRefs: Set<string>,
  counters: { passwordCount: number },
): DesktopCuaTreeDiff {
  const added = scrubNodeList(diff.added, passwordRefs, counters);
  const changed = diff.changed.map((change) => {
    const roleVal = typeof change.fields.role === "string" ? change.fields.role : "";
    const isPass =
      passwordRefs.has(change.ref) ||
      change.fields.isPassword === true ||
      (roleVal.length > 0 && PASSWORD_ROLE_RE.test(roleVal));

    const scrubbedFields: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(change.fields)) {
      if (isPass && key === "value") {
        scrubbedFields[key] = DESKTOP_CUA_PASSWORD_REDACTED;
      } else if (typeof val === "string") {
        scrubbedFields[key] = redactBrowserText(val);
      } else {
        scrubbedFields[key] = val;
      }
    }
    if (isPass && !("value" in scrubbedFields)) {
      // Keep original field keys intact unless value was present
    }
    return {
      ref: change.ref,
      fields: scrubbedFields,
    };
  });

  return {
    baseSnapshotId: diff.baseSnapshotId,
    added,
    removedRefs: [...diff.removedRefs],
    changed,
  };
}

/**
 * Defense-in-depth snapshot scrubber: forces `isPassword` / `secure_text_field` values to
 * `[REDACTED_PASSWORD]` and applies `redactBrowserText()` across node names, values, descriptions,
 * and `treeDiff` entries.
 */
export function scrubDesktopCuaSnapshot(snapshot: DesktopCuaSnapshotResult): DesktopCuaSnapshotResult {
  const passwordRefs = new Set<string>();
  const counters = { passwordCount: 0 };
  const tree = scrubNodeList(snapshot.tree, passwordRefs, counters);
  const diff = snapshot.diff ? scrubDiff(snapshot.diff, passwordRefs, counters) : undefined;

  return {
    ...snapshot,
    app: enrichAppIdentity(snapshot.app),
    tree,
    ...(diff ? { diff } : {}),
    redactedPasswordCount: Math.max(snapshot.redactedPasswordCount, counters.passwordCount),
  };
}

function normalizeA11yRole(role: string): string {
  return role.trim().toLowerCase().replace(/^ax/, "");
}

function matchesA11yQuery(
  node: DesktopCuaA11yNode,
  query: {
    role?: string;
    name?: string;
    nameContains?: string;
    descriptionContains?: string;
  },
): boolean {
  if (query.role !== undefined) {
    if (normalizeA11yRole(node.role) !== normalizeA11yRole(query.role)) {
      return false;
    }
  }
  if (query.name !== undefined) {
    if ((node.name ?? "").trim().toLowerCase() !== query.name.trim().toLowerCase()) {
      return false;
    }
  }
  if (query.nameContains !== undefined) {
    if (!(node.name ?? "").toLowerCase().includes(query.nameContains.toLowerCase())) {
      return false;
    }
  }
  if (query.descriptionContains !== undefined) {
    if (!(node.description ?? "").toLowerCase().includes(query.descriptionContains.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function countA11yNodes(nodes: readonly DesktopCuaA11yNode[]): number {
  let count = 0;
  for (const node of nodes) {
    count += 1;
    if (node.children && node.children.length > 0) {
      count += countA11yNodes(node.children);
    }
  }
  return count;
}

/**
 * Applies optional `DesktopCuaSnapshotFilter` (`role`, `nameContains`, `maxNodes`) AFTER password
 * scrubbing so `redactedPasswordCount` and `snapshotId` are always preserved.
 */
export function applyDesktopCuaSnapshotFilter(
  snapshot: DesktopCuaSnapshotResult,
  filter: DesktopCuaSnapshotFilter,
): DesktopCuaSnapshotResult {
  const parsedFilter = DesktopCuaSnapshotFilterSchema.parse(filter);
  const maxNodes = parsedFilter.maxNodes ?? Number.POSITIVE_INFINITY;
  let kept = 0;

  const filterList = (nodes: readonly DesktopCuaA11yNode[]): DesktopCuaA11yNode[] => {
    const out: DesktopCuaA11yNode[] = [];
    for (const node of nodes) {
      if (kept >= maxNodes) break;
      const matchesSelf = matchesA11yQuery(node, {
        ...(parsedFilter.role !== undefined ? { role: parsedFilter.role } : {}),
        ...(parsedFilter.nameContains !== undefined
          ? { nameContains: parsedFilter.nameContains }
          : {}),
      });
      if (matchesSelf) {
        kept += 1;
        const filteredChildren =
          node.children && node.children.length > 0 && kept < maxNodes
            ? filterList(node.children)
            : undefined;
        out.push({
          ...node,
          ...(filteredChildren && filteredChildren.length > 0
            ? { children: filteredChildren }
            : { children: undefined }),
        });
      } else if (node.children && node.children.length > 0) {
        const promoted = filterList(node.children);
        for (const child of promoted) {
          out.push(child);
        }
      }
    }
    return out;
  };

  const filteredTree = filterList(snapshot.tree).map((node) => {
    const cleanNode = (n: DesktopCuaA11yNode): DesktopCuaA11yNode => {
      if (n.children === undefined) {
        const copy = { ...n };
        delete copy.children;
        return copy;
      }
      return { ...n, children: n.children.map(cleanNode) };
    };
    return cleanNode(node);
  });

  return {
    ...snapshot,
    tree: filteredTree,
    nodeCount: countA11yNodes(filteredTree),
  };
}

function collectSemanticMatches(
  nodes: readonly DesktopCuaA11yNode[],
  query: DesktopCuaSemanticQuery,
  limit: number,
  out: DesktopCuaSemanticMatch[],
): void {
  for (const node of nodes) {
    if (out.length >= limit) return;
    if (matchesA11yQuery(node, query)) {
      out.push({
        ref: node.ref,
        role: node.role,
        ...(node.name !== undefined ? { name: node.name } : {}),
        ...(node.value !== undefined ? { value: node.value } : {}),
        ...(node.description !== undefined ? { description: node.description } : {}),
        ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
        ...(node.enabled !== undefined ? { enabled: node.enabled } : {}),
        ...(node.focused !== undefined ? { focused: node.focused } : {}),
      });
    }
    if (node.children && node.children.length > 0 && out.length < limit) {
      collectSemanticMatches(node.children, query, limit, out);
    }
  }
}

function scrubStringWithSecretSet(text: string, secrets: ReadonlySet<string>): string {
  let out = text;
  if (secrets.size > 0) {
    const sorted = [...secrets].filter((s) => s.length >= 2).sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED_INPUT]");
      }
    }
  }
  return redactBrowserText(out);
}

function scrubErrorWithSecretSet(err: unknown, secrets: ReadonlySet<string>): Error {
  if (err instanceof DesktopCuaError) {
    const scrubbedDetails = err.details
      ? scrubDetailsWithSecretSet(err.details, secrets)
      : undefined;
    return new DesktopCuaError(
      err.code,
      scrubStringWithSecretSet(err.message, secrets),
      scrubbedDetails,
    );
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  const next = new Error(scrubStringWithSecretSet(rawMessage, secrets));
  if (err instanceof Error && err.name) {
    next.name = err.name;
  }
  return next;
}

function scrubDetailsWithSecretSet(
  details: Record<string, unknown>,
  secrets: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(details)) {
    if (key === "text" && secrets.size > 0) {
      out[key] = "[REDACTED_INPUT]";
      continue;
    }
    if (typeof val === "string") {
      out[key] = scrubStringWithSecretSet(val, secrets);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      out[key] = scrubDetailsWithSecretSet(val as Record<string, unknown>, secrets);
    } else {
      out[key] = val;
    }
  }
  return out;
}

const FATAL_SCRIPT_SECURITY_CODES = new Set<DesktopCuaErrorCode>([
  "DESKTOP_CUA_DISABLED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "WINDOW_NOT_FOUND",
  "PASSWORD_FIELD_BLOCKED",
  "PERMISSION_DENIED",
  "INSECURE_TRANSPORT_BLOCKED",
  "DESKTOP_SESSION_LOCKED",
  "DESKTOP_SESSION_DISCONNECTED",
  "SECURE_DESKTOP_ACTIVE",
  "SECURE_INPUT_ACTIVE",
  "WINDOWS_SESSION_0_UNSUPPORTED",
  "HUMAN_INPUT_PREEMPTED",
]);

function scrubSensitiveString(text: string, sensitiveInput?: string): string {
  let out = text;
  if (sensitiveInput && sensitiveInput.length >= 2) {
    out = out.split(sensitiveInput).join("[REDACTED_INPUT]");
  }
  return redactBrowserText(out);
}

function scrubDetailsRecord(
  details: Record<string, unknown> | undefined,
  sensitiveInput?: string,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(details)) {
    if (key === "text" && sensitiveInput !== undefined) {
      out[key] = "[REDACTED_INPUT]";
      continue;
    }
    if (typeof val === "string") {
      out[key] = scrubSensitiveString(val, sensitiveInput);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      out[key] = scrubDetailsRecord(val as Record<string, unknown>, sensitiveInput);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function scrubActionError(err: unknown, sensitiveInput?: string): DesktopCuaError {
  if (err instanceof DesktopCuaError) {
    return new DesktopCuaError(
      err.code,
      scrubSensitiveString(err.message, sensitiveInput),
      scrubDetailsRecord(err.details, sensitiveInput),
    );
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  return new DesktopCuaError("HELPER_UNAVAILABLE", scrubSensitiveString(rawMessage, sensitiveInput));
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? pathWin32.join(...parts) : pathPosix.join(...parts);
}

/**
 * Discovers the native Desktop CUA helper binary in priority order:
 * - macOS: explicit override -> `/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app/Contents/MacOS/nous-cua-macos`
 *   -> `~/.nous/tools/NousCuaHelper.app/Contents/MacOS/nous-cua-macos` -> `~/.local/bin/nous-cua-macos`
 *   -> `<repo>/native/nous-cua-macos/.build/release/nous-cua-macos` -> `PATH`
 * - Windows: explicit override -> `~/.nous/tools/nous-cua-win.exe` -> `~/.local/bin/nous-cua-win.exe`
 *   -> `<repo>/native/nous-cua-win/target/release/nous-cua-win.exe` -> `PATH`
 * - Linux: explicit override -> `~/.nous/tools/nous-cua-linux` -> `~/.local/bin/nous-cua-linux`
 *   -> `<repo>/native/nous-cua-linux/target/release/nous-cua-linux` -> `PATH`
 */
export function resolveDesktopCuaHelperBinary(
  opts: ResolveDesktopCuaHelperOptions = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    return null;
  }

  const exists = opts.exists ?? isExistingFile;
  const home = opts.homeDir ?? homedir();
  const repoRoot = opts.repoRootDir ?? DEFAULT_REPO_ROOT;
  const extraBinDirs = opts.extraBinDirs ?? [];
  const lookupOnPath =
    opts.lookupOnPath ??
    (platform === process.platform
      ? (name: string, dirs?: string[]) => findExecutableOnPath(name, dirs)
      : () => null);

  if (opts.explicitPath !== undefined) {
    if (opts.explicitPath === null) return null;
    const trimmed = opts.explicitPath.trim();
    if (!trimmed) return null;
    return exists(trimmed) ? trimmed : null;
  }

  if (platform === "darwin") {
    const candidates = [
      "/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app/Contents/MacOS/nous-cua-macos",
      joinForPlatform(
        platform,
        home,
        ".nous",
        "tools",
        "NousCuaHelper.app",
        "Contents",
        "MacOS",
        "nous-cua-macos",
      ),
      joinForPlatform(platform, home, ".local", "bin", "nous-cua-macos"),
      joinForPlatform(platform, repoRoot, "native", "nous-cua-macos", ".build", "release", "nous-cua-macos"),
    ];
    for (const candidate of candidates) {
      if (exists(candidate)) return candidate;
    }
    return lookupOnPath("nous-cua-macos", extraBinDirs);
  }

  if (platform === "linux") {
    const linuxCandidates = [
      joinForPlatform(platform, home, ".nous", "tools", "nous-cua-linux"),
      joinForPlatform(platform, home, ".local", "bin", "nous-cua-linux"),
      joinForPlatform(platform, repoRoot, "native", "nous-cua-linux", "target", "release", "nous-cua-linux"),
    ];
    for (const candidate of linuxCandidates) {
      if (exists(candidate)) return candidate;
    }
    return lookupOnPath("nous-cua-linux", extraBinDirs);
  }

  const winCandidates = [
    joinForPlatform(platform, home, ".nous", "tools", "nous-cua-win.exe"),
    joinForPlatform(platform, home, ".local", "bin", "nous-cua-win.exe"),
    joinForPlatform(platform, repoRoot, "native", "nous-cua-win", "target", "release", "nous-cua-win.exe"),
  ];
  for (const candidate of winCandidates) {
    if (exists(candidate)) return candidate;
  }
  return lookupOnPath("nous-cua-win.exe", extraBinDirs) ?? lookupOnPath("nous-cua-win", extraBinDirs);
}

interface ResolvedLaunchSpec {
  command: string;
  args: string[];
  socketPath?: string;
  socketToken?: string;
  appBundlePath?: string;
  resolvedHelperPath?: string;
  attachExistingSocket?: boolean;
  cleanupSocketPath?: boolean;
  cleanupSocketDir?: string | null;
}

function resolveLaunchSpec(opts: {
  helperPath?: string | null;
  helperCommand?: DesktopCuaHelperCommand;
  platform: NodeJS.Platform;
  extraBinDirs?: string[];
}): ResolvedLaunchSpec | null {
  if (opts.helperCommand) {
    const appBundlePath =
      opts.platform === "darwin" ? extractMacOsAppBundlePath(opts.helperCommand.command) : null;
    return {
      command: opts.helperCommand.command,
      args: [...(opts.helperCommand.args ?? [])],
      socketPath: opts.helperCommand.socketPath,
      socketToken: opts.helperCommand.socketToken,
      ...(appBundlePath ? { appBundlePath } : {}),
      attachExistingSocket: Boolean(opts.helperCommand.socketPath),
    };
  }

  if (opts.helperPath !== undefined) {
    if (opts.helperPath === null) return null;
    const trimmed = opts.helperPath.trim();
    if (!trimmed || !isExistingFile(trimmed)) return null;
    const unwrapped = unwrapWindowsCommandShim(trimmed, { rejectUnwrappedBatch: true });
    const appBundlePath =
      opts.platform === "darwin" ? extractMacOsAppBundlePath(unwrapped.command) : null;
    return {
      command: unwrapped.command,
      args: unwrapped.argsPrefix,
      ...(appBundlePath ? { appBundlePath } : {}),
      resolvedHelperPath: appBundlePath ?? unwrapped.command,
    };
  }

  const discovered = resolveDesktopCuaHelperBinary({
    platform: opts.platform,
    extraBinDirs: opts.extraBinDirs,
  });
  if (!discovered) return null;
  const unwrapped = unwrapWindowsCommandShim(discovered, { rejectUnwrappedBatch: true });
  const appBundlePath =
    opts.platform === "darwin" ? extractMacOsAppBundlePath(unwrapped.command) : null;
  return {
    command: unwrapped.command,
    args: unwrapped.argsPrefix,
    ...(appBundlePath ? { appBundlePath } : {}),
    resolvedHelperPath: appBundlePath ?? unwrapped.command,
  };
}

function parseProbeCapabilitiesPayload(rawStdout: string): DesktopCuaCapabilities | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown;
      const direct = DesktopCuaCapabilitiesSchema.safeParse(parsed);
      if (direct.success) return direct.data;
      if (parsed && typeof parsed === "object" && "result" in parsed) {
        const enveloped = DesktopCuaCapabilitiesSchema.safeParse(
          (parsed as { result: unknown }).result,
        );
        if (enveloped.success) return enveloped.data;
      }
    } catch {
      // try previous line
    }
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const direct = DesktopCuaCapabilitiesSchema.safeParse(parsed);
    if (direct.success) return direct.data;
  } catch {
    // ignore
  }

  return null;
}

/**
 * Stateless capability probe (`--probe`): runs the helper binary in `os.tmpdir()` with
 * `shell: false`, `sanitizeSubprocessEnv()`, and a `killProcessTree` timeout guard.
 * Never leaves a persistent daemon running and never throws.
 */
export async function probeDesktopCuaCapabilities(
  opts: ProbeDesktopCuaCapabilitiesOptions = {},
): Promise<DesktopCuaCapabilities> {
  const platform = opts.platform ?? process.platform;
  const provider = defaultProviderForPlatform(platform);
  const fallback: DesktopCuaCapabilities = {
    available: false,
    provider,
    backgroundInput: false,
    unavailableReason: "HELPER_UNAVAILABLE",
  };

  let spec: ResolvedLaunchSpec | null = null;
  try {
    spec = resolveLaunchSpec({
      helperPath: opts.helperPath,
      helperCommand: opts.helperCommand,
      platform,
      extraBinDirs: opts.extraBinDirs,
    });
  } catch {
    return fallback;
  }
  if (!spec || !spec.command) {
    return fallback;
  }

  const attachResolvedHelperPath = (caps: DesktopCuaCapabilities): DesktopCuaCapabilities =>
    spec?.resolvedHelperPath && !caps.helperPath
      ? { ...caps, helperPath: spec.resolvedHelperPath }
      : caps;

  const timeoutMs = opts.timeoutMs ?? 4_000;

  // On macOS, probing a `.app` bundle via direct POSIX spawn inherits the parent's TCC identity
  // (e.g. `node` / LaunchAgent) instead of `dev.nous.cua-helper`. Launch a short-lived socket
  // probe via LaunchServices (`open -g -n -a`), query `capabilities`, and shut it down cleanly.
  if (platform === "darwin" && spec.appBundlePath) {
    const ephemeralBridge = new DesktopCuaBridge({
      policy: { enabled: true },
      helperPath: opts.helperPath,
      helperCommand: opts.helperCommand,
      platform,
      extraBinDirs: opts.extraBinDirs,
      idleEvictMs: 0,
      requestTimeoutMs: timeoutMs,
      macOsOpenCommand: opts.macOsOpenCommand,
    });
    try {
      const caps = await ephemeralBridge.probeCapabilitiesOverDaemon(timeoutMs);
      return attachResolvedHelperPath(caps);
    } catch {
      return attachResolvedHelperPath(fallback);
    } finally {
      await ephemeralBridge.dispose().catch(() => undefined);
    }
  }

  let child: ChildProcess;
  try {
    child = spawn(spec.command, [...spec.args, "--probe"], {
      cwd: tmpdir(),
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeSubprocessEnv(process.env),
    });
  } catch {
    return attachResolvedHelperPath(fallback);
  }

  let stdout = "";
  let closed = false;
  let timedOut = false;

  const closePromise = new Promise<void>((resolveClose) => {
    const finish = (): void => {
      if (closed) return;
      closed = true;
      resolveClose();
    };
    child.once("close", finish);
    child.once("error", finish);
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < MAX_PROBE_STDOUT_BYTES) {
      stdout += chunk.slice(0, MAX_PROBE_STDOUT_BYTES - stdout.length);
    }
  });
  child.stderr?.resume();

  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid && !closed) {
      void killProcessTree(child.pid, 1000);
    }
  }, timeoutMs);
  timer.unref();

  try {
    await closePromise;
  } finally {
    clearTimeout(timer);
  }

  if (timedOut) {
    return attachResolvedHelperPath(fallback);
  }

  const parsed = parseProbeCapabilitiesPayload(stdout);
  return attachResolvedHelperPath(parsed ?? fallback);
}

function mapHelperErrorToDesktopCuaError(errorObj: {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}): DesktopCuaError {
  let resolvedCode: DesktopCuaErrorCode = "HELPER_UNAVAILABLE";
  const fromData = DesktopCuaErrorCodeSchema.safeParse(errorObj.data?.errorCode);
  if (fromData.success) {
    resolvedCode = fromData.data;
  } else {
    const fromNumeric = JSONRPC_CODE_TO_ERROR_CODE.get(errorObj.code);
    if (fromNumeric) {
      resolvedCode = fromNumeric;
    }
  }
  const safeMsg = redactBrowserText(errorObj.message);
  const safeDetails = scrubDetailsRecord(errorObj.data);
  return new DesktopCuaError(resolvedCode, safeMsg, safeDetails);
}

/**
 * Persistent Native Desktop CUA Helper Daemon Bridge.
 * Manages lazy helper startup, line-buffered NDJSON JSON-RPC 2.0 (over stdio or per-profile
 * `0700`/`0600` Unix socket + bearer auth), bounded crash restart backoff, `.unref()` idle eviction,
 * per-window mutex serialization, and local defense-in-depth policy/redaction enforcement.
 */
export class DesktopCuaBridge {
  private readonly policy: DesktopCuaPolicy;
  private readonly helperPath?: string | null;
  private readonly helperCommand?: DesktopCuaHelperCommand;
  private readonly idleEvictMs: number;
  private readonly requestTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly profileRootDir?: string;
  private readonly extraBinDirs?: string[];
  private readonly macOsOpenCommand?: string;

  private daemon: ActiveDaemon | null = null;
  private startingPromise: Promise<ActiveDaemon> | null = null;
  private stoppingPromise: Promise<void> | null = null;
  private readonly activeStopPromises = new Set<Promise<void>>();
  private nextDaemonId = 0;
  private nextRpcId = 0;
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly windowCache = new Map<string, CachedWindowEntry>();
  private readonly windowLocks = new Map<string, Promise<void>>();
  private readonly trajectoryStore = new DesktopCuaTrajectoryStore();
  private crashTimestamps: number[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private inputMonitorDaemonId: number | null = null;
  private inputMonitorSupported = false;

  constructor(opts: DesktopCuaBridgeOptions = {}) {
    this.policy = DesktopCuaPolicySchema.parse(opts.policy ?? {});
    this.helperPath = opts.helperPath;
    this.helperCommand = opts.helperCommand;
    this.idleEvictMs = opts.idleEvictMs ?? DESKTOP_CUA_DEFAULT_IDLE_EVICT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DESKTOP_CUA_DEFAULT_REQUEST_TIMEOUT_MS;
    this.platform = opts.platform ?? process.platform;
    this.profileRootDir = opts.profileRootDir;
    this.extraBinDirs = opts.extraBinDirs;
    this.macOsOpenCommand = opts.macOsOpenCommand;
  }

  public getPolicy(): DesktopCuaPolicy {
    return DesktopCuaPolicySchema.parse(this.policy);
  }

  public getProfileRootDir(): string | undefined {
    return this.profileRootDir;
  }

  public getDaemonPid(): number | null {
    return this.daemon && !this.daemon.closed && !this.daemon.transportClosed
      ? this.daemon.pid
      : null;
  }

  public async withWindowLock<T>(windowId: string, fn: () => Promise<T>): Promise<T> {
    const key = windowId.trim() || "__default__";
    const prev = this.windowLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const next = prev.then(() => gate);
    this.windowLocks.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.windowLocks.get(key) === next) {
        this.windowLocks.delete(key);
      }
    }
  }

  /**
   * Stateless capability probe (`--probe` or ephemeral LaunchServices socket probe on macOS `.app`
   * bundles); never retains a persistent daemon.
   */
  public async probeCapabilities(): Promise<DesktopCuaCapabilities> {
    return probeDesktopCuaCapabilities({
      helperPath: this.helperPath,
      helperCommand: this.helperCommand,
      platform: this.platform,
      extraBinDirs: this.extraBinDirs,
      macOsOpenCommand: this.macOsOpenCommand,
    });
  }

  /**
   * Internal helper used by `probeDesktopCuaCapabilities` for short-lived macOS `.app` bundle
   * socket probing through LaunchServices.
   */
  public async probeCapabilitiesOverDaemon(timeoutMs?: number): Promise<DesktopCuaCapabilities> {
    this.clearIdleTimer();
    const daemon = await this.ensureDaemonStarted();
    const raw = await this.sendRpcOverDaemon(
      daemon,
      "capabilities",
      { refresh: true },
      timeoutMs ?? this.requestTimeoutMs,
    );
    return DesktopCuaCapabilitiesSchema.parse(raw);
  }

  private attachResolvedHelperPath(caps: DesktopCuaCapabilities): DesktopCuaCapabilities {
    if (caps.helperPath) return caps;
    try {
      const spec = resolveLaunchSpec({
        helperPath: this.helperPath,
        helperCommand: this.helperCommand,
        platform: this.platform,
        extraBinDirs: this.extraBinDirs,
      });
      if (spec?.resolvedHelperPath) {
        return { ...caps, helperPath: spec.resolvedHelperPath };
      }
    } catch {
      // ignore
    }
    return caps;
  }

  /**
   * Reports Desktop CUA capabilities cleanly without throwing on disabled policy or missing helper.
   */
  public async capabilities(params?: DesktopCuaCapabilitiesParams): Promise<DesktopCuaCapabilities> {
    const parsed = DesktopCuaCapabilitiesParamsSchema.parse(params ?? {});
    const provider = defaultProviderForPlatform(this.platform);

    if (!this.policy.enabled) {
      const probed = await this.probeCapabilities();
      return {
        ...probed,
        available: false,
        unavailableReason: "DESKTOP_CUA_DISABLED",
      };
    }

    if (this.daemon && !this.daemon.closed) {
      // On macOS, CGPreflightScreenCaptureAccess() is cached per-process; when an explicit
      // `refresh: true` check is requested while the LaunchServices daemon is idle, cycle it
      // cleanly so newly toggled System Settings permissions take effect immediately.
      if (
        parsed.refresh === true &&
        this.platform === "darwin" &&
        this.daemon.launchViaOpen &&
        this.pending.size === 0
      ) {
        await this.stopDaemon(this.daemon, "Refreshing Desktop CUA TCC permissions");
      } else {
        try {
          const raw = await this.callHelper("capabilities", parsed);
          return this.attachResolvedHelperPath(DesktopCuaCapabilitiesSchema.parse(raw));
        } catch (err) {
          const code = err instanceof DesktopCuaError ? err.code : "HELPER_UNAVAILABLE";
          return this.attachResolvedHelperPath({
            available: false,
            provider,
            backgroundInput: false,
            unavailableReason: code,
          });
        }
      }
    }

    if (this.helperCommand?.socketPath) {
      try {
        const raw = await this.callHelper("capabilities", parsed);
        return this.attachResolvedHelperPath(DesktopCuaCapabilitiesSchema.parse(raw));
      } catch (err) {
        const code = err instanceof DesktopCuaError ? err.code : "HELPER_UNAVAILABLE";
        return this.attachResolvedHelperPath({
          available: false,
          provider,
          backgroundInput: false,
          unavailableReason: code,
        });
      }
    }

    return this.probeCapabilities();
  }

  public async apps(params?: DesktopCuaAppsParams): Promise<DesktopCuaAppsResult> {
    this.assertEnabled();
    const parsed = DesktopCuaAppsParamsSchema.parse(params ?? {});
    const raw = await this.callHelper("apps", parsed);
    const result = DesktopCuaAppsResultSchema.parse(raw);
    return {
      apps: result.apps.map((item) => ({
        ...item,
        app: enrichAppIdentity(item.app),
      })),
    };
  }

  public async windows(params?: DesktopCuaWindowsInput): Promise<DesktopCuaWindowsResult> {
    this.assertEnabled();
    const parsed = DesktopCuaWindowsParamsSchema.parse(params ?? {});
    const raw = await this.callHelper("windows", parsed);
    const result = DesktopCuaWindowsResultSchema.parse(raw);

    const now = Date.now();
    const enrichedWindows = result.windows.map((win) => ({
      ...win,
      title: redactBrowserText(win.title),
      app: enrichAppIdentity(win.app),
    }));

    if (!parsed.appId && parsed.includeMinimized) {
      const activeIds = new Set(enrichedWindows.map((w) => w.windowId));
      for (const existingId of this.windowCache.keys()) {
        if (!activeIds.has(existingId)) {
          this.windowCache.delete(existingId);
        }
      }
    }

    for (const win of enrichedWindows) {
      this.windowCache.set(win.windowId, {
        windowId: win.windowId,
        app: win.app,
        title: win.title,
        focused: win.focused,
        updatedAt: now,
      });
    }

    return { windows: enrichedWindows };
  }

  public async preflight(params: DesktopCuaPreflightParams): Promise<DesktopCuaPreflightResult> {
    const parsed = DesktopCuaPreflightParamsSchema.parse(params);

    if (!this.policy.enabled) {
      return {
        allowed: false,
        reason: "DESKTOP_CUA_DISABLED",
        policyDecision: "deny",
        denyAllowSession: true,
      };
    }

    if (parsed.windowId) {
      const cached = await this.lookupWindowForPolicy(parsed.windowId);
      if (!cached) {
        return {
          allowed: false,
          reason: "WINDOW_NOT_FOUND",
          policyDecision: "deny",
          denyAllowSession: true,
        };
      }
      const evaluation = evaluateDesktopCuaPolicy(this.policy, cached.app, parsed.operation);
      return {
        allowed: evaluation.allowed,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        policyDecision: evaluation.policyDecision,
        denyAllowSession: evaluation.denyAllowSession,
        app: enrichAppIdentity(cached.app),
        windowTitle: cached.title,
      };
    }

    if (parsed.appId) {
      const appIdentity = await this.resolveAppIdentity(parsed.appId);
      const evaluation = evaluateDesktopCuaPolicy(this.policy, appIdentity, parsed.operation);
      return {
        allowed: evaluation.allowed,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        policyDecision: evaluation.policyDecision,
        denyAllowSession: evaluation.denyAllowSession,
        app: enrichAppIdentity(appIdentity),
      };
    }

    return {
      allowed: false,
      reason: "WINDOW_NOT_FOUND",
      policyDecision: "deny",
      denyAllowSession: true,
    };
  }

  private verifyPinnedProcessIdentity(
    pinned: PinnedProcessIdentity,
    freshApp: DesktopCuaVerifiedAppIdentity,
  ): void {
    const policyEval = evaluateDesktopCuaPolicy(this.policy, freshApp, "write");
    if (!policyEval.allowed || policyEval.policyDecision === "deny") {
      this.windowCache.delete(pinned.windowId);
      throw new DesktopCuaError(
        policyEval.reason ?? "APP_DENYLISTED",
        `Desktop CUA script blocked for "${freshApp.appId}"`,
        { windowId: pinned.windowId, appId: freshApp.appId },
      );
    }

    const sameAppId = normalizeDesktopCuaAppId(freshApp.appId) === pinned.normalizedAppId;
    const samePid = freshApp.pid === pinned.pid;
    const sameStartTime =
      pinned.processStartTimeMs === undefined ||
      freshApp.processStartTimeMs === undefined ||
      freshApp.processStartTimeMs === pinned.processStartTimeMs;

    if (!sameAppId || !samePid || !sameStartTime) {
      this.windowCache.delete(pinned.windowId);
      throw new DesktopCuaError(
        "WINDOW_NOT_FOUND",
        `Desktop CUA window "${pinned.windowId}" changed verified process identity mid-script`,
        {
          windowId: pinned.windowId,
          expectedAppId: pinned.normalizedAppId,
          actualAppId: freshApp.appId,
          expectedPid: pinned.pid,
          actualPid: freshApp.pid,
        },
      );
    }
  }

  private async snapshotUnlocked(
    parsed: DesktopCuaSnapshotParams,
    targetWindow: CachedWindowEntry,
    opts?: {
      onHelperCall?: () => void;
      pinnedIdentity?: PinnedProcessIdentity;
    },
  ): Promise<DesktopCuaSnapshotResult> {
    const helperParams: Record<string, unknown> = {
      windowId: parsed.windowId,
      maxDepth: parsed.maxDepth,
      interactiveOnly: parsed.interactiveOnly,
      delta: parsed.delta,
      ...(parsed.baseSnapshotId !== undefined ? { baseSnapshotId: parsed.baseSnapshotId } : {}),
    };

    let raw: unknown;
    try {
      opts?.onHelperCall?.();
      raw = await this.callHelper("snapshot", helperParams);
    } catch (err) {
      if (err instanceof DesktopCuaError && err.code === "WINDOW_NOT_FOUND") {
        this.windowCache.delete(parsed.windowId);
      }
      throw err;
    }

    const result = DesktopCuaSnapshotResultSchema.parse(raw);
    const effectiveApp = mergeVerifiedSameProcessIdentity(targetWindow.app, result.app);
    if (opts?.pinnedIdentity) {
      this.verifyPinnedProcessIdentity(opts.pinnedIdentity, effectiveApp);
    } else {
      const postEval = evaluateDesktopCuaPolicy(this.policy, effectiveApp, "read");
      if (!postEval.allowed || postEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          postEval.reason ?? "APP_DENYLISTED",
          `Desktop CUA snapshot blocked for "${effectiveApp.appId}"`,
          { windowId: parsed.windowId, appId: effectiveApp.appId },
        );
      }
    }

    const scrubbed = scrubDesktopCuaSnapshot({
      ...result,
      app: effectiveApp,
    });
    this.trajectoryStore.recordSnapshot(scrubbed);
    const finalResult = parsed.filter
      ? applyDesktopCuaSnapshotFilter(scrubbed, parsed.filter)
      : scrubbed;
    this.windowCache.set(finalResult.windowId, {
      windowId: finalResult.windowId,
      app: finalResult.app,
      title: targetWindow.title,
      ...(targetWindow.focused !== undefined ? { focused: targetWindow.focused } : {}),
      updatedAt: Date.now(),
    });
    return finalResult;
  }

  private async screenshotUnlocked(
    parsed: DesktopCuaScreenshotParams,
    targetWindow: CachedWindowEntry,
    opts?: {
      onHelperCall?: () => void;
      pinnedIdentity?: PinnedProcessIdentity;
    },
  ): Promise<DesktopCuaScreenshotResult> {
    const effectiveMaxWidth = Math.min(
      parsed.maxWidth ?? this.policy.maxScreenshotWidth,
      this.policy.maxScreenshotWidth,
    );
    const requestParams = {
      ...parsed,
      maxWidth: effectiveMaxWidth,
    };

    let raw: unknown;
    try {
      opts?.onHelperCall?.();
      raw = await this.callHelper("screenshot", requestParams);
    } catch (err) {
      if (err instanceof DesktopCuaError && err.code === "WINDOW_NOT_FOUND") {
        this.windowCache.delete(parsed.windowId);
      }
      throw err;
    }

    const result = DesktopCuaScreenshotResultSchema.parse(raw);
    const effectiveApp = mergeVerifiedSameProcessIdentity(targetWindow.app, result.app);
    if (opts?.pinnedIdentity) {
      this.verifyPinnedProcessIdentity(opts.pinnedIdentity, effectiveApp);
    } else {
      const postEval = evaluateDesktopCuaPolicy(this.policy, effectiveApp, "screenshot");
      if (!postEval.allowed || postEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          postEval.reason ?? "APP_DENYLISTED",
          `Desktop CUA screenshot blocked for "${effectiveApp.appId}"`,
          { windowId: parsed.windowId, appId: effectiveApp.appId },
        );
      }
    }

    const decodedBytes = Buffer.byteLength(result.base64, "base64");
    const actualBytes = Math.max(result.byteSize, decodedBytes);
    if (actualBytes > DESKTOP_CUA_MAX_SCREENSHOT_BYTES) {
      throw new DesktopCuaError(
        "HELPER_UNAVAILABLE",
        `Desktop CUA screenshot payload (${actualBytes} bytes) exceeds 4 MiB limit`,
        {
          windowId: parsed.windowId,
          byteSize: actualBytes,
          maxBytes: DESKTOP_CUA_MAX_SCREENSHOT_BYTES,
        },
      );
    }

    const enrichedApp = enrichAppIdentity(effectiveApp);
    this.windowCache.set(result.windowId, {
      windowId: result.windowId,
      app: enrichedApp,
      title: targetWindow.title,
      ...(targetWindow.focused !== undefined ? { focused: targetWindow.focused } : {}),
      updatedAt: Date.now(),
    });

    return {
      ...result,
      app: enrichedApp,
    };
  }

  private async actionUnlocked(
    effectiveParams: DesktopCuaActionParams,
    opts?: { onHelperCall?: () => void; recordTrajectory?: boolean },
  ): Promise<DesktopCuaActionResult> {
    const isSensitiveInputAction =
      effectiveParams.action === "type_text" || effectiveParams.action === "set_value";
    const sensitiveInput = isSensitiveInputAction ? effectiveParams.text : undefined;

    try {
      opts?.onHelperCall?.();
      const raw = await this.callHelper("action", effectiveParams);
      const result = DesktopCuaActionResultSchema.parse(raw);
      if (result.ok && opts?.recordTrajectory !== false) {
        this.trajectoryStore.recordAction(effectiveParams);
      }
      if (result.detail !== undefined) {
        return {
          ...result,
          detail: scrubSensitiveString(result.detail, sensitiveInput),
        };
      }
      return result;
    } catch (err) {
      if (
        err instanceof DesktopCuaError &&
        err.code === "WINDOW_NOT_FOUND" &&
        effectiveParams.windowId
      ) {
        this.windowCache.delete(effectiveParams.windowId);
      }
      throw scrubActionError(err, sensitiveInput);
    }
  }

  public async snapshot(params: DesktopCuaSnapshotInput): Promise<DesktopCuaSnapshotResult> {
    this.assertEnabled();
    const parsed = DesktopCuaSnapshotParamsSchema.parse(params);

    const targetWindow = await this.requireWindowForPolicy(parsed.windowId);
    const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "read");
    if (!preEval.allowed || preEval.policyDecision === "deny") {
      throw new DesktopCuaError(
        preEval.reason ?? "APP_NOT_ALLOWLISTED",
        `Desktop CUA snapshot blocked for "${targetWindow.app.appId}"`,
        { windowId: parsed.windowId, appId: targetWindow.app.appId },
      );
    }

    return this.withWindowLock(parsed.windowId, () => this.snapshotUnlocked(parsed, targetWindow));
  }

  public async screenshot(params: DesktopCuaScreenshotInput): Promise<DesktopCuaScreenshotResult> {
    this.assertEnabled();
    const parsed = DesktopCuaScreenshotParamsSchema.parse(params);

    const targetWindow = await this.requireWindowForPolicy(parsed.windowId);
    const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "screenshot");
    if (!preEval.allowed || preEval.policyDecision === "deny") {
      throw new DesktopCuaError(
        preEval.reason ?? "APP_NOT_ALLOWLISTED",
        `Desktop CUA screenshot blocked for "${targetWindow.app.appId}"`,
        { windowId: parsed.windowId, appId: targetWindow.app.appId },
      );
    }

    return this.withWindowLock(parsed.windowId, () => this.screenshotUnlocked(parsed, targetWindow));
  }

  public async action(params: DesktopCuaActionParams): Promise<DesktopCuaActionResult> {
    this.assertEnabled();
    const parsed = DesktopCuaActionParamsSchema.parse(params);
    const effectiveParams: DesktopCuaActionParams = {
      ...parsed,
      focusPolicy: parsed.focusPolicy ?? this.policy.defaultFocusPolicy,
    };

    let lockKey: string;
    if (effectiveParams.windowId) {
      const targetWindow = await this.requireWindowForPolicy(effectiveParams.windowId);
      const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "write");
      if (!preEval.allowed || preEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          preEval.reason ?? "APP_NOT_ALLOWLISTED",
          `Desktop CUA action "${effectiveParams.action}" blocked for "${targetWindow.app.appId}"`,
          { windowId: effectiveParams.windowId, appId: targetWindow.app.appId },
        );
      }
      lockKey = effectiveParams.windowId;
    } else if (effectiveParams.action === "launch_app" && effectiveParams.appId) {
      const candidateApp = await this.resolveAppIdentity(effectiveParams.appId);
      const preEval = evaluateDesktopCuaPolicy(this.policy, candidateApp, "write");
      if (!preEval.allowed || preEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          preEval.reason ?? "APP_NOT_ALLOWLISTED",
          `Desktop CUA launch_app blocked for "${candidateApp.appId}"`,
          { appId: candidateApp.appId },
        );
      }
      lockKey = `app:${normalizeDesktopCuaAppId(candidateApp.appId)}`;
    } else {
      throw new DesktopCuaError(
        "WINDOW_NOT_FOUND",
        `Desktop CUA action "${effectiveParams.action}" requires windowId (or appId for launch_app)`,
      );
    }

    return this.withWindowLock(lockKey, () => this.actionUnlocked(effectiveParams));
  }

  /**
   * Executes a single-window capability-restricted JS script inside an isolated Worker + VM
   * sandbox while holding a single outer `withWindowLock(windowId)` across script execution and
   * `finalObserve`. Pins verified OS process identity and scrubs all raw typed inputs from logs,
   * serialized return values, and errors.
   */
  private async armInputMonitor(): Promise<boolean> {
    try {
      const daemonId = this.daemon?.id ?? null;
      if (daemonId !== null && this.inputMonitorDaemonId === daemonId && !this.inputMonitorSupported) {
        return false;
      }
      const raw = await this.callHelper("input_monitor", { action: "arm" });
      const parsed = DesktopCuaInputMonitorResultSchema.safeParse(raw);
      const currentDaemonId = this.daemon?.id ?? null;
      this.inputMonitorDaemonId = currentDaemonId;
      this.inputMonitorSupported = parsed.success && parsed.data.supported;
      return this.inputMonitorSupported;
    } catch {
      this.inputMonitorDaemonId = this.daemon?.id ?? null;
      this.inputMonitorSupported = false;
      return false;
    }
  }

  private async checkInputPreempted(windowId?: string): Promise<void> {
    const currentDaemonId = this.daemon?.id ?? null;
    if (!this.inputMonitorSupported || currentDaemonId !== this.inputMonitorDaemonId) {
      return;
    }
    let raw: unknown;
    try {
      raw = await this.callHelper("input_monitor", { action: "check" });
    } catch (err) {
      if (err instanceof DesktopCuaError && err.code === "HUMAN_INPUT_PREEMPTED") {
        throw err;
      }
      return;
    }
    const parsed = DesktopCuaInputMonitorResultSchema.safeParse(raw);
    if (parsed.success && parsed.data.preempted) {
      const reason = parsed.data.reason ?? "physical_input";
      throw new DesktopCuaError(
        "HUMAN_INPUT_PREEMPTED",
        `Desktop CUA paused: physical human input detected (${reason})`,
        {
          ...(windowId ? { windowId } : {}),
          reason,
          ...(parsed.data.timestampMs !== undefined ? { timestampMs: parsed.data.timestampMs } : {}),
          retryable: true,
        },
      );
    }
  }

  private async disarmInputMonitor(): Promise<void> {
    const currentDaemonId = this.daemon?.id ?? null;
    if (!this.inputMonitorSupported || currentDaemonId !== this.inputMonitorDaemonId) {
      return;
    }
    try {
      await this.callHelper("input_monitor", { action: "disarm" });
    } catch {
      // ignore best-effort cleanup failure
    }
  }

  public async script(
    params: DesktopCuaScriptInput,
    opts?: { signal?: AbortSignal },
  ): Promise<DesktopCuaScriptResult> {
    this.assertEnabled();
    const parsed = DesktopCuaScriptParamsSchema.parse(params);
    const startedAt = Date.now();

    const targetWindow = await this.requireWindowForPolicy(parsed.windowId);
    const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "write");
    if (!preEval.allowed || preEval.policyDecision === "deny") {
      throw new DesktopCuaError(
        preEval.reason ?? "APP_NOT_ALLOWLISTED",
        `Desktop CUA script blocked for "${targetWindow.app.appId}"`,
        { windowId: parsed.windowId, appId: targetWindow.app.appId },
      );
    }

    const pinnedIdentity: PinnedProcessIdentity = {
      windowId: parsed.windowId,
      pid: targetWindow.app.pid,
      ...(targetWindow.app.processStartTimeMs !== undefined
        ? { processStartTimeMs: targetWindow.app.processStartTimeMs }
        : {}),
      normalizedAppId: normalizeDesktopCuaAppId(targetWindow.app.appId),
    };

    const defaultFocusPolicy: DesktopCuaFocusPolicy =
      parsed.focusPolicy ?? this.policy.defaultFocusPolicy;
    const defaultMaxDepth = parsed.snapshotMaxDepth ?? 6;
    const defaultInteractiveOnly = parsed.snapshotInteractiveOnly ?? true;
    const MAX_SCRIPT_KEYFRAMES = 3;

    return this.withWindowLock(parsed.windowId, async () => {
      const typedSecrets = new Set<string>();
      const keyframes: DesktopCuaScriptKeyframe[] = [];
      let helperCalls = 0;
      let lastSnapshotId: string | undefined;
      let latestApp: DesktopCuaVerifiedAppIdentity = enrichAppIdentity(targetWindow.app);
      let focused: boolean | undefined = targetWindow.focused;

      const countHelperCall = (): void => {
        helperCalls += 1;
      };
      const redactText = (text: string): string => scrubStringWithSecretSet(text, typedSecrets);

      const asObjectRecord = (val: unknown, opName: string): Record<string, unknown> => {
        if (val === undefined || val === null) return {};
        if (typeof val !== "object" || Array.isArray(val)) {
          throw new Error(`INVALID_ARGUMENT: win.${opName} expects an options object`);
        }
        return val as Record<string, unknown>;
      };

      const parseSemanticQuery = (raw: unknown, opName: string): DesktopCuaSemanticQuery => {
        const obj = asObjectRecord(raw, opName);
        const query: DesktopCuaSemanticQuery = {};
        if (typeof obj.role === "string" && obj.role.trim().length > 0) {
          query.role = obj.role.trim();
        }
        if (typeof obj.name === "string" && obj.name.trim().length > 0) {
          query.name = obj.name.trim();
        }
        if (typeof obj.nameContains === "string" && obj.nameContains.trim().length > 0) {
          query.nameContains = obj.nameContains.trim();
        }
        if (
          typeof obj.descriptionContains === "string" &&
          obj.descriptionContains.trim().length > 0
        ) {
          query.descriptionContains = obj.descriptionContains.trim();
        }
        if (typeof obj.interactiveOnly === "boolean") {
          query.interactiveOnly = obj.interactiveOnly;
        }
        if (typeof obj.maxDepth === "number" && Number.isInteger(obj.maxDepth)) {
          query.maxDepth = Math.max(1, Math.min(16, obj.maxDepth));
        }
        if (typeof obj.limit === "number" && Number.isInteger(obj.limit)) {
          query.limit = Math.max(1, Math.min(200, obj.limit));
        }
        return query;
      };

      const takeSnapshotInScript = async (snapOpts: {
        maxDepth?: number;
        interactiveOnly?: boolean;
        delta?: boolean;
        baseSnapshotId?: string;
        filter?: DesktopCuaSnapshotFilter;
      }): Promise<DesktopCuaSnapshotResult> => {
        const snapParams = DesktopCuaSnapshotParamsSchema.parse({
          windowId: parsed.windowId,
          maxDepth: snapOpts.maxDepth ?? defaultMaxDepth,
          interactiveOnly: snapOpts.interactiveOnly ?? defaultInteractiveOnly,
          delta: snapOpts.delta ?? false,
          ...(snapOpts.baseSnapshotId ? { baseSnapshotId: snapOpts.baseSnapshotId } : {}),
          ...(snapOpts.filter ? { filter: snapOpts.filter } : {}),
        });
        const snap = await this.snapshotUnlocked(snapParams, targetWindow, {
          onHelperCall: countHelperCall,
          pinnedIdentity,
        });
        lastSnapshotId = snap.snapshotId;
        latestApp = snap.app;
        return snap;
      };

      const runFind = async (
        query: DesktopCuaSemanticQuery,
        limitOverride?: number,
      ): Promise<{ snapshotId: string; matches: DesktopCuaSemanticMatch[] }> => {
        const snap = await takeSnapshotInScript({
          maxDepth: query.maxDepth ?? defaultMaxDepth,
          interactiveOnly: query.interactiveOnly ?? false,
          delta: false,
        });
        const limit = limitOverride ?? query.limit ?? 20;
        const matches: DesktopCuaSemanticMatch[] = [];
        collectSemanticMatches(snap.tree, query, limit, matches);
        return { snapshotId: snap.snapshotId, matches };
      };

      const normalizeClickArgs = (rawArgs: unknown[], opName: string): Record<string, unknown> => {
        const first = rawArgs[0];
        if (typeof first === "string") {
          const extra = rawArgs[1] !== undefined ? asObjectRecord(rawArgs[1], opName) : {};
          return { ...extra, target: first };
        }
        return asObjectRecord(first, opName);
      };

      const runClickAction = async (
        action: "click" | "double_click" | "right_click",
        rawArgs: unknown[],
        opName: string,
      ): Promise<DesktopCuaActionResult> => {
        const obj = normalizeClickArgs(rawArgs, opName);
        const target =
          typeof obj.target === "string" && obj.target.trim().length > 0
            ? obj.target.trim()
            : undefined;
        if (!target && obj.point === undefined) {
          throw new Error(
            `INVALID_ARGUMENT: win.${opName} requires either \`target\` (e.g. win.${opName}("@u1")) or \`point\``,
          );
        }
        const actionParams = DesktopCuaActionParamsSchema.parse({
          windowId: parsed.windowId,
          action,
          ...(target ? { target } : {}),
          ...(typeof obj.snapshotId === "string" && obj.snapshotId.trim().length > 0
            ? { snapshotId: obj.snapshotId.trim() }
            : {}),
          ...(obj.point !== undefined ? { point: obj.point } : {}),
          focusPolicy: (obj.focusPolicy as DesktopCuaFocusPolicy | undefined) ?? defaultFocusPolicy,
        });
        const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
        if (res.focusChanged) focused = true;
        return res;
      };

      const executeOp = async (
        op: Exclude<DesktopCuaScriptOpName, "sleep">,
        args: unknown[],
        opCtx: { signal: AbortSignal; remainingMs: number },
      ): Promise<unknown> => {
        switch (op) {
          case "snapshot": {
            const obj = asObjectRecord(args[0], "snapshot");
            const filter =
              obj.filter !== undefined
                ? DesktopCuaSnapshotFilterSchema.parse(obj.filter)
                : undefined;
            return takeSnapshotInScript({
              ...(typeof obj.maxDepth === "number" ? { maxDepth: obj.maxDepth } : {}),
              ...(typeof obj.interactiveOnly === "boolean"
                ? { interactiveOnly: obj.interactiveOnly }
                : {}),
              ...(typeof obj.delta === "boolean" ? { delta: obj.delta } : {}),
              ...(typeof obj.baseSnapshotId === "string" && obj.baseSnapshotId.trim().length > 0
                ? { baseSnapshotId: obj.baseSnapshotId.trim() }
                : obj.delta === true && lastSnapshotId
                  ? { baseSnapshotId: lastSnapshotId }
                  : {}),
              ...(filter ? { filter } : {}),
            });
          }

          case "find": {
            const query = parseSemanticQuery(args[0], "find");
            return runFind(query);
          }

          case "exists": {
            const query = parseSemanticQuery(args[0], "exists");
            const found = await runFind(query, 1);
            return found.matches.length > 0;
          }

          case "waitFor": {
            const obj = asObjectRecord(args[0], "waitFor");
            const query = parseSemanticQuery(obj, "waitFor");
            const gone = obj.gone === true;
            const rawPollMs =
              typeof obj.pollMs === "number" && Number.isFinite(obj.pollMs)
                ? Math.trunc(obj.pollMs)
                : 150;
            const pollMs = Math.max(50, Math.min(1_000, rawPollMs));
            const rawTimeoutMs =
              typeof obj.timeoutMs === "number" && Number.isFinite(obj.timeoutMs)
                ? Math.trunc(obj.timeoutMs)
                : 5_000;
            const effectiveTimeoutMs = Math.max(1, Math.min(opCtx.remainingMs, rawTimeoutMs));
            const waitDeadline = Date.now() + effectiveTimeoutMs;

            while (true) {
              if (opCtx.signal.aborted) {
                throw new Error("Desktop CUA script aborted during waitFor");
              }
              await this.checkInputPreempted(parsed.windowId);
              const found = await runFind(query, 1);
              if (gone) {
                if (found.matches.length === 0) {
                  return { matched: true, snapshotId: found.snapshotId };
                }
              } else if (found.matches.length > 0) {
                return {
                  matched: true,
                  snapshotId: found.snapshotId,
                  node: found.matches[0],
                };
              }
              const leftMs = waitDeadline - Date.now();
              if (leftMs <= 0) {
                throw new Error(
                  `WAIT_FOR_TIMEOUT: Timed out after ${effectiveTimeoutMs}ms waiting for element ${gone ? "to disappear" : "to appear"}`,
                );
              }
              await sleepAbortable(Math.min(pollMs, leftMs), opCtx.signal);
            }
          }

          case "click":
            return runClickAction("click", args, "click");

          case "doubleClick":
            return runClickAction("double_click", args, "doubleClick");

          case "rightClick":
            return runClickAction("right_click", args, "rightClick");

          case "clickMatch": {
            const obj = asObjectRecord(args[0], "clickMatch");
            const query = parseSemanticQuery(obj, "clickMatch");
            const rawIndex =
              typeof obj.index === "number" && Number.isInteger(obj.index) ? obj.index : 0;
            if (rawIndex < 0 || rawIndex >= 200) {
              throw new Error("INVALID_ARGUMENT: win.clickMatch `index` must be between 0 and 199");
            }
            const rawButton = typeof obj.button === "string" ? obj.button.trim() : "left";
            let action: "click" | "double_click" | "right_click";
            if (rawButton === "" || rawButton === "left") {
              action = "click";
            } else if (rawButton === "double") {
              action = "double_click";
            } else if (rawButton === "right") {
              action = "right_click";
            } else {
              throw new Error(
                `INVALID_ARGUMENT: win.clickMatch \`button\` must be "left", "double", or "right" (got "${rawButton}")`,
              );
            }

            const found = await runFind(query, Math.max(rawIndex + 1, 20));
            const chosen = found.matches[rawIndex];
            if (!chosen) {
              throw new Error(
                `ELEMENT_NOT_FOUND: win.clickMatch found ${found.matches.length} match(es), none at index ${rawIndex}`,
              );
            }
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action,
              target: chosen.ref,
              snapshotId: found.snapshotId,
              focusPolicy:
                (obj.focusPolicy as DesktopCuaFocusPolicy | undefined) ?? defaultFocusPolicy,
            });
            const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
            if (res.focusChanged) focused = true;
            return {
              ...res,
              snapshotId: found.snapshotId,
              matched: chosen,
            };
          }

          case "typeText":
          case "setValue": {
            let obj: Record<string, unknown>;
            if (typeof args[0] === "string") {
              if (typeof args[1] === "string") {
                const extra = args[2] !== undefined ? asObjectRecord(args[2], op) : {};
                obj = { ...extra, target: args[0], text: args[1] };
              } else {
                const extra = args[1] !== undefined ? asObjectRecord(args[1], op) : {};
                obj = { ...extra, text: args[0] };
              }
            } else {
              obj = asObjectRecord(args[0], op);
            }
            if (typeof obj.text !== "string") {
              throw new Error(`INVALID_ARGUMENT: win.${op} requires string \`text\``);
            }
            if (obj.text.length >= 2) {
              typedSecrets.add(obj.text);
            }
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action: op === "typeText" ? "type_text" : "set_value",
              ...(typeof obj.target === "string" && obj.target.trim().length > 0
                ? { target: obj.target.trim() }
                : {}),
              ...(typeof obj.snapshotId === "string" && obj.snapshotId.trim().length > 0
                ? { snapshotId: obj.snapshotId.trim() }
                : {}),
              text: obj.text,
              focusPolicy:
                (obj.focusPolicy as DesktopCuaFocusPolicy | undefined) ?? defaultFocusPolicy,
            });
            const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
            if (res.focusChanged) focused = true;
            return res;
          }

          case "pressKey": {
            let obj: Record<string, unknown>;
            if (typeof args[0] === "string") {
              const extra = args[1] !== undefined ? asObjectRecord(args[1], "pressKey") : {};
              obj = { ...extra, keys: [args[0]] };
            } else if (Array.isArray(args[0])) {
              const extra = args[1] !== undefined ? asObjectRecord(args[1], "pressKey") : {};
              obj = { ...extra, keys: args[0] };
            } else {
              obj = asObjectRecord(args[0], "pressKey");
            }
            if (
              !Array.isArray(obj.keys) ||
              obj.keys.length === 0 ||
              obj.keys.length > 8 ||
              obj.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
            ) {
              throw new Error(
                "INVALID_ARGUMENT: win.pressKey requires `keys` (string or array of 1..8 non-empty strings)",
              );
            }
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action: "press_key",
              keys: obj.keys,
              focusPolicy:
                (obj.focusPolicy as DesktopCuaFocusPolicy | undefined) ?? defaultFocusPolicy,
            });
            const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
            if (res.focusChanged) focused = true;
            return res;
          }

          case "scroll": {
            let obj: Record<string, unknown>;
            if (typeof args[0] === "string") {
              const extra =
                typeof args[1] === "number"
                  ? {
                      ...(args[2] !== undefined ? asObjectRecord(args[2], "scroll") : {}),
                      amount: args[1],
                    }
                  : args[1] !== undefined
                    ? asObjectRecord(args[1], "scroll")
                    : {};
              obj = { ...extra, direction: args[0] };
            } else {
              obj = asObjectRecord(args[0], "scroll");
            }
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action: "scroll",
              ...(typeof obj.target === "string" && obj.target.trim().length > 0
                ? { target: obj.target.trim() }
                : {}),
              ...(typeof obj.snapshotId === "string" && obj.snapshotId.trim().length > 0
                ? { snapshotId: obj.snapshotId.trim() }
                : {}),
              ...(obj.point !== undefined ? { point: obj.point } : {}),
              direction: obj.direction,
              ...(obj.amount !== undefined ? { amount: obj.amount } : {}),
              focusPolicy:
                (obj.focusPolicy as DesktopCuaFocusPolicy | undefined) ?? defaultFocusPolicy,
            });
            const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
            if (res.focusChanged) focused = true;
            return res;
          }

          case "focus": {
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action: "focus",
            });
            const res = await this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
            focused = true;
            return res;
          }

          case "moveResize": {
            let bounds: unknown;
            if (
              typeof args[0] === "number" &&
              typeof args[1] === "number" &&
              typeof args[2] === "number" &&
              typeof args[3] === "number"
            ) {
              bounds = { x: args[0], y: args[1], width: args[2], height: args[3] };
            } else {
              const obj = asObjectRecord(args[0], "moveResize");
              bounds = obj.bounds !== undefined ? obj.bounds : obj;
            }
            const actionParams = DesktopCuaActionParamsSchema.parse({
              windowId: parsed.windowId,
              action: "move_resize",
              bounds,
            });
            return this.actionUnlocked(actionParams, { onHelperCall: countHelperCall });
          }

          case "screenshot": {
            if (keyframes.length >= MAX_SCRIPT_KEYFRAMES) {
              throw new Error(
                `DESKTOP_CUA_SCRIPT_KEYFRAME_LIMIT: win.screenshot() is capped at ${MAX_SCRIPT_KEYFRAMES} keyframes per script`,
              );
            }
            const obj = asObjectRecord(args[0], "screenshot");
            const label =
              typeof obj.label === "string" && obj.label.trim().length > 0
                ? redactText(obj.label.trim()).slice(0, 120)
                : undefined;
            const shotParams = DesktopCuaScreenshotParamsSchema.parse({
              windowId: parsed.windowId,
              annotated: obj.annotated === true,
              format: obj.format === "png" ? "png" : (parsed.screenshotFormat ?? "jpeg"),
              quality:
                typeof obj.quality === "number"
                  ? obj.quality
                  : (parsed.screenshotQuality ?? 82),
              ...(typeof obj.maxWidth === "number"
                ? { maxWidth: obj.maxWidth }
                : parsed.screenshotMaxWidth !== undefined
                  ? { maxWidth: parsed.screenshotMaxWidth }
                  : {}),
              ...(obj.crop !== undefined ? { crop: obj.crop } : {}),
              inlineImage: true,
            });
            const shot = await this.screenshotUnlocked(shotParams, targetWindow, {
              onHelperCall: countHelperCall,
              pinnedIdentity,
            });
            latestApp = shot.app;
            keyframes.push({
              ...(label ? { label } : {}),
              screenshot: shot,
            });
            return {
              screenshotId: shot.screenshotId,
              ...(label ? { label } : {}),
              mimeType: shot.mimeType,
              byteSize: shot.byteSize,
              imageSizePx: shot.imageSizePx,
              windowBoundsLogical: shot.windowBoundsLogical,
              ...(shot.cropBoundsLogical ? { cropBoundsLogical: shot.cropBoundsLogical } : {}),
              dpiScale: shot.dpiScale,
              redactedRegionsCount: shot.redactedRegionsCount,
            };
          }

          case "assert": {
            const first = args[0];
            const customMsg =
              typeof args[1] === "string" && args[1].trim().length > 0 ? args[1].trim() : undefined;
            if (first && typeof first === "object" && !Array.isArray(first)) {
              const obj = first as Record<string, unknown>;
              const query = parseSemanticQuery(obj, "assert");
              const gone = obj.gone === true;
              const rawTimeoutMs =
                typeof obj.timeoutMs === "number" && Number.isFinite(obj.timeoutMs)
                  ? Math.trunc(obj.timeoutMs)
                  : 0;
              const effectiveTimeoutMs = Math.max(0, Math.min(opCtx.remainingMs, rawTimeoutMs));
              const assertDeadline = Date.now() + effectiveTimeoutMs;
              while (true) {
                if (opCtx.signal.aborted) {
                  throw new Error("Desktop CUA script aborted during assert");
                }
                await this.checkInputPreempted(parsed.windowId);
                const found = await runFind(query, 1);
                const satisfied = gone ? found.matches.length === 0 : found.matches.length > 0;
                if (satisfied) {
                  return {
                    ok: true,
                    snapshotId: found.snapshotId,
                    ...(found.matches[0] ? { node: found.matches[0] } : {}),
                  };
                }
                const leftMs = assertDeadline - Date.now();
                if (leftMs <= 0) {
                  throw new Error(
                    `ASSERTION_FAILED: ${customMsg ?? `Expected element ${gone ? "to be absent" : "to exist"} (${JSON.stringify(query)})`}`,
                  );
                }
                await sleepAbortable(Math.min(120, leftMs), opCtx.signal);
              }
            }
            if (!first) {
              throw new Error(`ASSERTION_FAILED: ${customMsg ?? "Condition evaluated to falsy"}`);
            }
            return { ok: true };
          }
        }
      };

      await this.armInputMonitor();
      try {
        const runResult = await runSandboxedDesktopCuaScript(
          {
            executeOp,
            beforeOp: async () => {
              await this.checkInputPreempted(parsed.windowId);
            },
            redactText,
            isFatalSecurityError: (err) =>
              err instanceof DesktopCuaError && FATAL_SCRIPT_SECURITY_CODES.has(err.code),
          },
          {
            script: parsed.script,
            maxOps: parsed.maxOps,
            timeoutMs: parsed.timeoutMs,
            signal: opts?.signal,
          },
        );

        let finalSnapshot: DesktopCuaSnapshotResult | undefined;
        let finalScreenshot: DesktopCuaScreenshotResult | undefined;

        if (!opts?.signal?.aborted) {
          if (parsed.finalObserve === "delta_snapshot") {
            finalSnapshot = await takeSnapshotInScript({
              maxDepth: defaultMaxDepth,
              interactiveOnly: defaultInteractiveOnly,
              delta: Boolean(lastSnapshotId),
              ...(lastSnapshotId ? { baseSnapshotId: lastSnapshotId } : {}),
            });
          } else if (parsed.finalObserve === "snapshot") {
            finalSnapshot = await takeSnapshotInScript({
              maxDepth: defaultMaxDepth,
              interactiveOnly: defaultInteractiveOnly,
              delta: false,
            });
          } else if (parsed.finalObserve === "screenshot") {
            const shotParams = DesktopCuaScreenshotParamsSchema.parse({
              windowId: parsed.windowId,
              annotated: false,
              format: parsed.screenshotFormat ?? "jpeg",
              quality: parsed.screenshotQuality ?? 82,
              ...(parsed.screenshotMaxWidth !== undefined
                ? { maxWidth: parsed.screenshotMaxWidth }
                : {}),
              ...(parsed.inlineImage !== undefined ? { inlineImage: parsed.inlineImage } : {}),
            });
            finalScreenshot = await this.screenshotUnlocked(shotParams, targetWindow, {
              onHelperCall: countHelperCall,
              pinnedIdentity,
            });
            latestApp = finalScreenshot.app;
          }
        }

        const safeWindowTitle = redactText(targetWindow.title);
        return DesktopCuaScriptResultSchema.parse({
          ok: true,
          windowId: parsed.windowId,
          app: latestApp,
          ...(runResult.hasResult ? { result: runResult.result } : {}),
          logs: runResult.logs,
          stateSummary: {
            windowId: parsed.windowId,
            appId: latestApp.appId,
            windowTitle: safeWindowTitle,
            ...(focused !== undefined ? { focused } : {}),
            opsExecuted: runResult.opsExecuted,
            helperCalls,
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(lastSnapshotId ? { lastSnapshotId } : {}),
          },
          ...(keyframes.length > 0 ? { keyframes } : {}),
          ...(finalSnapshot ? { finalSnapshot } : {}),
          ...(finalScreenshot ? { finalScreenshot } : {}),
        });
      } catch (err) {
        if (err instanceof DesktopCuaScriptExecutionError && !opts?.signal?.aborted) {
          let recoverySnapshot: DesktopCuaSnapshotResult | undefined;
          try {
            recoverySnapshot = await takeSnapshotInScript({
              maxDepth: defaultMaxDepth,
              interactiveOnly: defaultInteractiveOnly,
              delta: false,
            });
          } catch (snapErr) {
            if (
              snapErr instanceof DesktopCuaError &&
              FATAL_SCRIPT_SECURITY_CODES.has(snapErr.code)
            ) {
              throw scrubErrorWithSecretSet(snapErr, typedSecrets);
            }
          }
          const safeWindowTitle = redactText(targetWindow.title);
          return DesktopCuaScriptResultSchema.parse({
            ok: false,
            error: redactText(err.errorMessage),
            ...(err.failedOp ? { failedOp: err.failedOp } : {}),
            windowId: parsed.windowId,
            app: latestApp,
            logs: err.logs.map(redactText),
            stateSummary: {
              windowId: parsed.windowId,
              appId: latestApp.appId,
              windowTitle: safeWindowTitle,
              ...(focused !== undefined ? { focused } : {}),
              opsExecuted: err.opsExecuted,
              helperCalls,
              durationMs: Math.max(0, Date.now() - startedAt),
              ...(lastSnapshotId ? { lastSnapshotId } : {}),
            },
            ...(keyframes.length > 0 ? { keyframes } : {}),
            ...(recoverySnapshot ? { recoverySnapshot } : {}),
          });
        }
        throw scrubErrorWithSecretSet(err, typedSecrets);
      } finally {
        await this.disarmInputMonitor();
      }
    });
  }

  /**
   * Returns a shallow copy of the bounded secret-free action trajectory recorded for a window.
   */
  public getWindowTrajectory(windowId: string, maxEntries?: number): DesktopCuaTrajectoryEntry[] {
    return this.trajectoryStore.getTrajectory(windowId, maxEntries);
  }

  /**
   * Compiles the recorded per-window Desktop CUA trajectory into a validated, secret-free,
   * parameterized `DesktopCuaFlow` with ranked multi-candidate stable AX/UIA locators and zero `@uN` refs.
   */
  public async compileFlow(params: DesktopCuaFlowCompileInput): Promise<DesktopCuaFlow> {
    this.assertEnabled();
    const parsed = DesktopCuaFlowCompileParamsSchema.parse(params);
    const targetWindow = await this.requireWindowForPolicy(parsed.windowId);
    const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "read");
    if (!preEval.allowed || preEval.policyDecision === "deny") {
      throw new DesktopCuaError(
        preEval.reason ?? "APP_NOT_ALLOWLISTED",
        `Desktop CUA flow compile blocked for "${targetWindow.app.appId}"`,
        { windowId: parsed.windowId, appId: targetWindow.app.appId },
      );
    }

    const trajectory = this.trajectoryStore.getTrajectory(
      parsed.windowId,
      parsed.maxTrajectoryEntries,
    );
    return compileDesktopCuaFlow(parsed, {
      appId: targetWindow.app.appId,
      windowTitle: targetWindow.title,
      platform: this.platform,
      defaultFocusPolicy: this.policy.defaultFocusPolicy,
      trajectory,
    });
  }

  /**
   * Executes a compiled `DesktopCuaFlow` directly inside one outer `withWindowLock(windowId)`
   * with 0 LLM turns and 0 Worker spawns, enforcing strict app identity pinning, input scrubbing,
   * deterministic assertions, and single-point `needs_heal` recovery (never downgrading hard security errors).
   */
  public async runFlow(
    params: DesktopCuaFlowRunInput,
    opts?: { signal?: AbortSignal },
  ): Promise<DesktopCuaFlowRunResult> {
    this.assertEnabled();
    const parsed = DesktopCuaFlowRunParamsSchema.parse(params);

    const targetWindow = await this.requireWindowForPolicy(parsed.windowId);
    const preEval = evaluateDesktopCuaPolicy(this.policy, targetWindow.app, "write");
    if (!preEval.allowed || preEval.policyDecision === "deny") {
      throw new DesktopCuaError(
        preEval.reason ?? "APP_NOT_ALLOWLISTED",
        `Desktop CUA flow "${parsed.flow.slug}" blocked for "${targetWindow.app.appId}"`,
        { windowId: parsed.windowId, appId: targetWindow.app.appId },
      );
    }

    if (!matchesFlowAppIdentity(parsed.flow.appId, targetWindow.app)) {
      throw new DesktopCuaError(
        "APP_NOT_ALLOWLISTED",
        `Desktop CUA flow "${parsed.flow.slug}" is bound to app "${parsed.flow.appId}" and cannot execute on window "${parsed.windowId}" belonging to "${targetWindow.app.appId}"`,
        {
          windowId: parsed.windowId,
          expectedAppId: parsed.flow.appId,
          actualAppId: targetWindow.app.appId,
        },
      );
    }

    const pinnedIdentity: PinnedProcessIdentity = {
      windowId: parsed.windowId,
      pid: targetWindow.app.pid,
      ...(targetWindow.app.processStartTimeMs !== undefined
        ? { processStartTimeMs: targetWindow.app.processStartTimeMs }
        : {}),
      normalizedAppId: normalizeDesktopCuaAppId(targetWindow.app.appId),
    };

    return this.withWindowLock(parsed.windowId, async () => {
      let helperCalls = 0;
      const countHelperCall = (): void => {
        helperCalls += 1;
      };

      await this.armInputMonitor();
      try {
        return await executeDesktopCuaFlow(
          parsed,
          enrichAppIdentity(targetWindow.app),
          targetWindow.title,
          targetWindow.focused,
          this.policy.defaultFocusPolicy,
          {
            takeSnapshot: (snapParams) =>
              this.snapshotUnlocked(snapParams, targetWindow, {
                onHelperCall: countHelperCall,
                pinnedIdentity,
              }),
            takeScreenshot: (shotParams) =>
              this.screenshotUnlocked(shotParams, targetWindow, {
                onHelperCall: countHelperCall,
                pinnedIdentity,
              }),
            executeAction: (actionParams) =>
              this.actionUnlocked(actionParams, {
                onHelperCall: countHelperCall,
                recordTrajectory: false,
              }),
            getWindowTitle: async () => {
              countHelperCall();
              const raw = await this.callHelper("windows", { includeMinimized: true });
              const parsedWin = DesktopCuaWindowsResultSchema.parse(raw);
              const found = parsedWin.windows.find((w) => w.windowId === parsed.windowId);
              if (!found) {
                this.windowCache.delete(parsed.windowId);
                throw new DesktopCuaError(
                  "WINDOW_NOT_FOUND",
                  `Window "${parsed.windowId}" disappeared during flow execution`,
                  { windowId: parsed.windowId },
                );
              }
              const effectiveApp = mergeVerifiedSameProcessIdentity(targetWindow.app, found.app);
              this.verifyPinnedProcessIdentity(pinnedIdentity, effectiveApp);
              const safeTitle = redactBrowserText(found.title);
              this.windowCache.set(found.windowId, {
                windowId: found.windowId,
                app: enrichAppIdentity(effectiveApp),
                title: safeTitle,
                focused: found.focused,
                updatedAt: Date.now(),
              });
              return safeTitle;
            },
            getHelperCallCount: () => helperCalls,
            redactText: (text, extraSecrets) => scrubStringWithSecretSet(text, extraSecrets),
            scrubError: (err, extraSecrets) => scrubErrorWithSecretSet(err, extraSecrets),
            extractErrorCode: (err) => (err instanceof DesktopCuaError ? err.code : null),
            makePasswordBlockedError: (detail) =>
              new DesktopCuaError("PASSWORD_FIELD_BLOCKED", detail, {
                windowId: parsed.windowId,
                appId: targetWindow.app.appId,
              }),
            checkHumanInputPreempted: () => this.checkInputPreempted(parsed.windowId),
          },
          opts,
        );
      } finally {
        await this.disarmInputMonitor();
      }
    });
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();

    if (this.startingPromise) {
      try {
        await this.startingPromise;
      } catch {
        // startup already failed cleanly
      }
    }

    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }

    const active = this.daemon;
    if (active) {
      await this.stopDaemon(active, "DesktopCuaBridge disposed");
    }

    if (this.activeStopPromises.size > 0) {
      await Promise.allSettled([...this.activeStopPromises]);
    }

    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge disposed"));
    }

    this.windowCache.clear();
    this.trajectoryStore.clearAll();
  }

  private assertEnabled(): void {
    if (!this.policy.enabled) {
      throw new DesktopCuaError(
        "DESKTOP_CUA_DISABLED",
        "Native Desktop CUA is disabled in node policy (set node.desktopCua.enabled=true to opt in)",
      );
    }
    if (this.disposed) {
      throw new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge has been disposed");
    }
  }

  private async lookupWindowForPolicy(windowId: string): Promise<CachedWindowEntry | null> {
    const cached = this.windowCache.get(windowId);
    if (cached && Date.now() - cached.updatedAt <= WINDOW_CACHE_TTL_MS) {
      return cached;
    }
    await this.windows({ includeMinimized: true });
    return this.windowCache.get(windowId) ?? null;
  }

  private async requireWindowForPolicy(windowId: string): Promise<CachedWindowEntry> {
    const entry = await this.lookupWindowForPolicy(windowId);
    if (!entry) {
      throw new DesktopCuaError("WINDOW_NOT_FOUND", `Window "${windowId}" not found`, { windowId });
    }
    return entry;
  }

  private async resolveAppIdentity(appId: string): Promise<DesktopCuaVerifiedAppIdentity> {
    const trimmed = appId.trim();
    const synthetic: DesktopCuaVerifiedAppIdentity = {
      appId: trimmed,
      pid: 0,
    };

    // Short-circuit hard-denylisted apps without spawning helper
    if (isHardDenylistedApp(synthetic)) {
      return enrichAppIdentity(synthetic);
    }

    const normTarget = normalizeDesktopCuaAppId(trimmed);
    const matchesIdentity = (app: DesktopCuaVerifiedAppIdentity): boolean => {
      if (normalizeDesktopCuaAppId(app.appId) === normTarget) return true;
      if (app.bundleId && normalizeDesktopCuaAppId(app.bundleId) === normTarget) return true;
      if (app.packageFamilyName && normalizeDesktopCuaAppId(app.packageFamilyName) === normTarget) return true;
      if (app.executablePath && normalizeDesktopCuaAppId(app.executablePath) === normTarget) return true;
      return false;
    };

    for (const entry of this.windowCache.values()) {
      if (Date.now() - entry.updatedAt <= WINDOW_CACHE_TTL_MS && matchesIdentity(entry.app)) {
        return entry.app;
      }
    }

    try {
      const running = await this.apps({ includeBackground: true });
      const found = running.apps.find((item) => matchesIdentity(item.app));
      if (found) return found.app;
    } catch (err) {
      if (err instanceof DesktopCuaError && err.code !== "HELPER_UNAVAILABLE") {
        throw err;
      }
    }

    return enrichAppIdentity(synthetic);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleEviction(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.daemon || this.daemon.closed || this.pending.size > 0) return;
    if (this.idleEvictMs <= 0) return;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.evictIdleDaemon();
    }, this.idleEvictMs);
    this.idleTimer.unref();
  }

  private async evictIdleDaemon(): Promise<void> {
    if (this.disposed || this.pending.size > 0 || !this.daemon || this.daemon.closed) return;
    const active = this.daemon;
    await this.stopDaemon(active, "Desktop CUA helper evicted due to idle timeout");
  }

  private pruneCrashTimestamps(now = Date.now()): void {
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS);
  }

  private async ensureDaemonStarted(): Promise<ActiveDaemon> {
    if (this.disposed) {
      throw new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge has been disposed");
    }

    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (this.activeStopPromises.size > 0) {
      await Promise.allSettled([...this.activeStopPromises]);
    }

    if (this.daemon && !this.daemon.closed && !this.daemon.transportClosed) {
      return this.daemon;
    }

    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.pruneCrashTimestamps();
    if (this.crashTimestamps.length >= MAX_CONSECUTIVE_CRASHES) {
      throw new DesktopCuaError(
        "HELPER_UNAVAILABLE",
        `Desktop CUA helper crashed ${this.crashTimestamps.length} consecutive times within ${CRASH_WINDOW_MS / 1000}s; restart backoff tripped`,
        {
          consecutiveCrashes: this.crashTimestamps.length,
          windowMs: CRASH_WINDOW_MS,
          retryable: false,
        },
      );
    }

    const startTask = (async (): Promise<ActiveDaemon> => {
      if (this.crashTimestamps.length > 0) {
        const backoffMs = Math.min(100 * 2 ** (this.crashTimestamps.length - 1), 1000);
        await sleepUnref(backoffMs);
      }

      if (this.disposed) {
        throw new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge disposed during startup");
      }

      const spec = resolveLaunchSpec({
        helperPath: this.helperPath,
        helperCommand: this.helperCommand,
        platform: this.platform,
        extraBinDirs: this.extraBinDirs,
      });

      if (!spec) {
        throw new DesktopCuaError(
          "HELPER_UNAVAILABLE",
          `No Desktop CUA helper binary available for platform "${this.platform}"`,
        );
      }

      let launchSpec = spec;
      if (this.platform === "darwin" && spec.appBundlePath && !spec.socketPath) {
        const tag = `${process.pid}-${this.nextDaemonId + 1}-${randomBytes(4).toString("hex")}`;
        const managed = resolveManagedAppBundleSocket(this.profileRootDir, this.platform, tag);
        launchSpec = {
          ...spec,
          socketPath: managed.socketPath,
          socketToken: spec.socketToken ?? randomBytes(24).toString("hex"),
          cleanupSocketPath: true,
          cleanupSocketDir: managed.cleanupSocketDir,
        };
      }

      const daemon = launchSpec.socketPath
        ? await this.startSocketDaemon(launchSpec)
        : this.startStdioDaemon(launchSpec);

      if (this.disposed) {
        await this.stopDaemon(daemon, "DesktopCuaBridge disposed during startup");
        throw new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge disposed during startup");
      }

      this.daemon = daemon;
      return daemon;
    })();

    this.startingPromise = startTask;
    try {
      return await startTask;
    } finally {
      if (this.startingPromise === startTask) {
        this.startingPromise = null;
      }
    }
  }

  private startStdioDaemon(spec: { command: string; args: string[] }): ActiveDaemon {
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: tmpdir(),
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: sanitizeSubprocessEnv(process.env),
      });
    } catch (err) {
      throw new DesktopCuaError(
        "HELPER_UNAVAILABLE",
        `Failed to spawn Desktop CUA helper: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!child.stdin || !child.stdout) {
      if (child.pid) void killProcessTree(child.pid, 1000);
      throw new DesktopCuaError(
        "HELPER_UNAVAILABLE",
        "Desktop CUA helper did not expose stdio pipes",
      );
    }

    const daemonId = ++this.nextDaemonId;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((res) => {
      resolveClose = res;
    });

    const daemon: ActiveDaemon = {
      id: daemonId,
      transportKind: "stdio",
      launchViaOpen: false,
      child,
      pid: child.pid ?? null,
      socket: null,
      socketPath: null,
      cleanupSocketPath: false,
      cleanupSocketDir: null,
      writer: child.stdin,
      closePromise,
      transportClosed: false,
      closed: false,
      intentionalShutdown: false,
      stopPromise: null,
      lineBuffer: "",
      stderrTail: "",
    };

    child.stdin.on("error", () => {
      // Handled via close/error lifecycle
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.handleNdjsonChunk(daemon, chunk);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const combined = daemon.stderrTail + chunk;
      daemon.stderrTail =
        combined.length > MAX_STDERR_TAIL_CHARS
          ? combined.slice(combined.length - MAX_STDERR_TAIL_CHARS)
          : combined;
    });

    const onExit = (reason: string): void => {
      if (daemon.closed) return;
      daemon.transportClosed = true;
      daemon.closed = true;
      resolveClose();
      this.handleDaemonClosed(daemon, reason);
    };

    child.once("error", (err) => {
      onExit(
        `Desktop CUA helper process error: ${err.message}${formatStderrDiagnostic(daemon.stderrTail)}`,
      );
    });
    child.once("close", (code, signal) => {
      const suffix = formatStderrDiagnostic(daemon.stderrTail);
      onExit(
        `Desktop CUA helper exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
      );
    });

    return daemon;
  }

  private async startSocketDaemon(spec: ResolvedLaunchSpec): Promise<ActiveDaemon> {
    const socketPath = spec.socketPath!;
    const launchViaOpen = Boolean(this.platform === "darwin" && spec.appBundlePath);
    const socketToken =
      spec.socketToken ?? (launchViaOpen ? randomBytes(24).toString("hex") : undefined);
    const socketDir = dirname(socketPath);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        const dirStat = lstatSync(socketDir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          throw new DesktopCuaError(
            "PERMISSION_DENIED",
            `Desktop CUA socket directory "${socketDir}" is not a regular directory`,
          );
        }
        if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
          throw new DesktopCuaError(
            "PERMISSION_DENIED",
            `Desktop CUA socket directory "${socketDir}" is not owned by the current user`,
          );
        }
        chmodSync(socketDir, 0o700);
      } catch (err) {
        if (err instanceof DesktopCuaError) throw err;
        // ignore if non-owner check/chmod not supported
      }
    }

    let child: ChildProcess | null = null;
    let childClosed = false;
    let childSpawnError = false;
    let childExitCode: number | null = null;
    let childExitSignal: NodeJS.Signals | null = null;
    let resolveChildClose: () => void = () => {};
    let childClosePromise: Promise<void> = Promise.resolve();
    const stderrState = { tail: "" };
    let activeDaemonRef: ActiveDaemon | null = null;

    const tryConnectOnce = (): Promise<Socket> =>
      new Promise<Socket>((resolveSocket, rejectSocket) => {
        const sock = createConnection(socketPath);
        const onConnect = (): void => {
          sock.off("error", onError);
          resolveSocket(sock);
        };
        const onError = (err: Error): void => {
          sock.off("connect", onConnect);
          sock.destroy();
          rejectSocket(err);
        };
        sock.once("connect", onConnect);
        sock.once("error", onError);
      });

    let socket: Socket | null = null;
    if (!launchViaOpen || spec.attachExistingSocket) {
      try {
        socket = await tryConnectOnce();
      } catch {
        socket = null;
      }
    }

    if (!socket) {
      if (!spec.command) {
        throw new DesktopCuaError(
          "HELPER_UNAVAILABLE",
          `Unable to connect to Desktop CUA socket at "${socketPath}"`,
        );
      }

      if (existsSync(socketPath)) {
        try {
          rmSync(socketPath, { force: true });
        } catch {
          // ignore
        }
      }

      let spawnCommand = spec.command;
      let spawnArgs = spec.args.length > 0 ? spec.args : ["--socket", socketPath];
      if (launchViaOpen && spec.appBundlePath) {
        const openSpec = buildMacOsLaunchServicesSpec({
          appBundlePath: spec.appBundlePath,
          socketPath,
          socketToken: socketToken!,
          parentPid: process.pid,
          openBinaryPath: this.macOsOpenCommand,
          extraArgs: spec.args,
        });
        spawnCommand = openSpec.command;
        spawnArgs = openSpec.args;
      }

      try {
        child = spawn(spawnCommand, spawnArgs, {
          cwd: tmpdir(),
          shell: false,
          detached: !launchViaOpen && process.platform !== "win32",
          stdio: ["ignore", "ignore", "pipe"],
          env: sanitizeSubprocessEnv(process.env),
        });
      } catch (err) {
        throw new DesktopCuaError(
          "HELPER_UNAVAILABLE",
          scrubSensitiveString(
            `Failed to spawn Desktop CUA socket helper: ${err instanceof Error ? err.message : String(err)}`,
            socketToken,
          ),
        );
      }

      childClosePromise = new Promise<void>((res) => {
        resolveChildClose = res;
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        const combined = stderrState.tail + chunk;
        stderrState.tail =
          combined.length > MAX_STDERR_TAIL_CHARS
            ? combined.slice(combined.length - MAX_STDERR_TAIL_CHARS)
            : combined;
        if (activeDaemonRef) {
          activeDaemonRef.stderrTail = stderrState.tail;
        }
      });
      child.once("error", (err) => {
        const combined = stderrState.tail + `\n${err.message}`;
        stderrState.tail =
          combined.length > MAX_STDERR_TAIL_CHARS
            ? combined.slice(combined.length - MAX_STDERR_TAIL_CHARS)
            : combined;
        childSpawnError = true;
        childClosed = true;
        resolveChildClose();
      });
      child.once("close", (code, signal) => {
        childExitCode = code;
        childExitSignal = signal;
        childClosed = true;
        resolveChildClose();
      });

      const deadline = Date.now() + SOCKET_CONNECT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        // For direct spawn, helper exit means startup failed. For macOS `/usr/bin/open -g -n -a`,
        // `open` exits 0 immediately after handoff to LaunchServices while the `.app` binds the socket;
        // only abort early if `open` itself failed with non-zero exit code / signal / spawn error.
        if (childClosed) {
          if (!launchViaOpen || childSpawnError || childExitCode !== 0 || childExitSignal !== null) {
            break;
          }
        }
        try {
          socket = await tryConnectOnce();
          break;
        } catch {
          await sleepUnref(25);
        }
      }

      if (!socket) {
        if (!launchViaOpen && child.pid && !childClosed) {
          await killProcessTree(child.pid, 1000);
          await childClosePromise;
        }
        if (spec.cleanupSocketPath) {
          try {
            rmSync(socketPath, { force: true });
          } catch {
            // ignore
          }
          cleanupEmptyManagedTmpSocketDir(socketPath);
        }
        if (spec.cleanupSocketDir) {
          try {
            rmSync(spec.cleanupSocketDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
        const suffix = formatStderrDiagnostic(stderrState.tail, socketToken);
        const launcherFailed =
          childClosed && (!launchViaOpen || childSpawnError || childExitCode !== 0 || childExitSignal !== null);
        const message = launcherFailed
          ? `Desktop CUA socket helper exited (code=${childExitCode ?? "null"}, signal=${childExitSignal ?? "null"})${suffix}`
          : `Timed out waiting for Desktop CUA helper socket at "${socketPath}"${suffix}`;
        throw new DesktopCuaError("HELPER_UNAVAILABLE", scrubSensitiveString(message, socketToken));
      }
    }

    if (process.platform !== "win32" && existsSync(socketPath)) {
      try {
        const st = statSync(socketPath);
        if ((st.mode & 0o077) !== 0) {
          chmodSync(socketPath, 0o600);
        }
      } catch {
        socket.destroy();
        if (!launchViaOpen && child?.pid && !childClosed) {
          await killProcessTree(child.pid, 1000);
          await childClosePromise;
        }
        throw new DesktopCuaError(
          "PERMISSION_DENIED",
          `Desktop CUA socket "${socketPath}" has overly permissive mode (expected 0600)`,
        );
      }
    }

    const daemonId = ++this.nextDaemonId;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((res) => {
      resolveClose = res;
    });

    const trackedChild = launchViaOpen ? null : child;
    const daemon: ActiveDaemon = {
      id: daemonId,
      transportKind: "socket",
      launchViaOpen,
      child: trackedChild,
      pid: trackedChild?.pid ?? null,
      socket,
      socketPath,
      cleanupSocketPath: Boolean(spec.cleanupSocketPath),
      cleanupSocketDir: spec.cleanupSocketDir ?? null,
      writer: socket,
      closePromise,
      transportClosed: false,
      closed: false,
      intentionalShutdown: false,
      stopPromise: null,
      lineBuffer: "",
      stderrTail: stderrState.tail,
    };
    activeDaemonRef = daemon;

    let closeNotified = false;
    const notifyClosed = (reason: string): void => {
      if (closeNotified) return;
      closeNotified = true;
      daemon.transportClosed = true;
      if (!trackedChild) {
        daemon.closed = true;
        resolveClose();
      }
      this.handleDaemonClosed(daemon, reason);
    };

    if (trackedChild) {
      void childClosePromise.then(() => {
        daemon.closed = true;
        resolveClose();
      });
    }

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.handleNdjsonChunk(daemon, chunk);
    });
    socket.once("error", (err) => {
      notifyClosed(
        `Desktop CUA socket error: ${err.message}${formatStderrDiagnostic(daemon.stderrTail, socketToken)}`,
      );
    });
    socket.once("close", () => {
      notifyClosed(
        `Desktop CUA helper socket closed${formatStderrDiagnostic(daemon.stderrTail, socketToken)}`,
      );
    });

    if (trackedChild) {
      trackedChild.once("close", (code, signal) => {
        socket.destroy();
        const suffix = formatStderrDiagnostic(daemon.stderrTail, socketToken);
        notifyClosed(
          `Desktop CUA socket helper exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
        );
      });
    }

    const extractPositivePid = (payload: unknown): number | null => {
      if (
        payload &&
        typeof payload === "object" &&
        "pid" in payload &&
        typeof (payload as { pid?: unknown }).pid === "number" &&
        Number.isInteger((payload as { pid: number }).pid) &&
        (payload as { pid: number }).pid > 0
      ) {
        return (payload as { pid: number }).pid;
      }
      return null;
    };

    if (socketToken) {
      try {
        const authRaw = await this.sendRpcOverDaemon(daemon, "auth", { token: socketToken }, 5_000);
        if (launchViaOpen && daemon.pid === null) {
          daemon.pid = extractPositivePid(authRaw);
        }
      } catch (err) {
        await this.stopDaemon(daemon, "Desktop CUA socket auth failed");
        if (err instanceof DesktopCuaError) throw err;
        throw new DesktopCuaError("PERMISSION_DENIED", "Desktop CUA socket authentication failed");
      }
    }

    // For LaunchServices-spawned `.app` helpers, capture the actual helper PID via `ping`
    // if `auth` did not already report it so timeout/recycle/dispose can reliably terminate it.
    if (launchViaOpen && daemon.pid === null) {
      try {
        const pingRaw = await this.sendRpcOverDaemon(daemon, "ping", {}, 2_000);
        daemon.pid = extractPositivePid(pingRaw);
      } catch {
        // Older helper binaries may not return `pid` in `ping`; shutdown RPC still works cleanly.
      }
    }

    return daemon;
  }

  private handleDaemonClosed(daemon: ActiveDaemon, reason: string): void {
    if (this.daemon === daemon) {
      this.daemon = null;
      this.clearIdleTimer();
    }

    if (!daemon.intentionalShutdown) {
      this.pruneCrashTimestamps();
      this.crashTimestamps.push(Date.now());
    }

    for (const [id, pending] of this.pending.entries()) {
      if (pending.daemonId !== daemon.id) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new DesktopCuaError("HELPER_UNAVAILABLE", reason));
    }
  }

  private handleNdjsonChunk(daemon: ActiveDaemon, chunk: string): void {
    daemon.lineBuffer += chunk;
    if (daemon.lineBuffer.length > MAX_NDJSON_BUFFER_BYTES) {
      daemon.lineBuffer = "";
      void this.stopDaemon(daemon, "Desktop CUA helper exceeded maximum NDJSON frame size");
      return;
    }

    let newlineIdx = daemon.lineBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const rawLine = daemon.lineBuffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
      daemon.lineBuffer = daemon.lineBuffer.slice(newlineIdx + 1);
      if (rawLine.length > 0) {
        this.processResponseLine(daemon, rawLine);
      }
      newlineIdx = daemon.lineBuffer.indexOf("\n");
    }
  }

  private processResponseLine(daemon: ActiveDaemon, rawLine: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLine) as unknown;
    } catch {
      return;
    }

    const parsed = DesktopCuaHelperResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    const response = parsed.data;
    if (response.id === null) return;

    const pending = this.pending.get(response.id);
    if (!pending || pending.daemonId !== daemon.id) return;

    clearTimeout(pending.timer);
    this.pending.delete(response.id);

    if ("error" in response && response.error) {
      pending.reject(mapHelperErrorToDesktopCuaError(response.error));
    } else {
      this.crashTimestamps = [];
      pending.resolve(response.result);
    }

    if (this.pending.size === 0 && !daemon.intentionalShutdown) {
      this.scheduleIdleEviction();
    }
  }

  private async callHelper(
    method: DesktopCuaHelperMethod,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.clearIdleTimer();
    const daemon = await this.ensureDaemonStarted();
    return this.sendRpcOverDaemon(daemon, method, params, this.requestTimeoutMs);
  }

  private sendRpcOverDaemon(
    daemon: ActiveDaemon,
    method: DesktopCuaHelperMethod,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (daemon.closed || daemon.transportClosed || !daemon.writer.writable) {
      return Promise.reject(
        new DesktopCuaError("HELPER_UNAVAILABLE", "Desktop CUA helper transport is closed"),
      );
    }

    const id = ++this.nextRpcId;
    const request: DesktopCuaHelperRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    return new Promise<unknown>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        const timeoutMsg = `Desktop CUA helper request "${method}" timed out after ${timeoutMs}ms`;
        rejectRpc(
          new DesktopCuaError("HELPER_UNAVAILABLE", timeoutMsg, {
            method,
            timeoutMs,
            retryable: true,
          }),
        );
        if (method !== "shutdown") {
          // Recycle wedged daemon immediately (preserving crash backoff via intentional=false)
          // so the next call spawns a fresh helper instead of hitting the same hung process.
          if (this.daemon === daemon) {
            this.daemon = null;
          }
          void this.stopDaemon(daemon, timeoutMsg, { intentional: false });
        } else if (this.pending.size === 0 && !daemon.intentionalShutdown) {
          this.scheduleIdleEviction();
        }
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        method,
        resolve: resolveRpc,
        reject: rejectRpc,
        timer,
        daemonId: daemon.id,
      });

      try {
        daemon.writer.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRpc(
          new DesktopCuaError(
            "HELPER_UNAVAILABLE",
            `Failed writing Desktop CUA request "${method}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  private async stopDaemon(
    daemon: ActiveDaemon,
    reason: string,
    opts?: { intentional?: boolean },
  ): Promise<void> {
    if (daemon.stopPromise) {
      return daemon.stopPromise;
    }

    const intentional = opts?.intentional ?? true;
    const task = (async (): Promise<void> => {
      daemon.intentionalShutdown = intentional;
      if (this.daemon === daemon) {
        this.daemon = null;
      }
      this.clearIdleTimer();

      for (const [id, pending] of this.pending.entries()) {
        if (pending.daemonId !== daemon.id) continue;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new DesktopCuaError("HELPER_UNAVAILABLE", reason));
      }

      if (intentional && !daemon.closed && !daemon.transportClosed && daemon.writer.writable) {
        try {
          const raw = await this.sendRpcOverDaemon(
            daemon,
            "shutdown",
            {},
            SHUTDOWN_RPC_TIMEOUT_MS,
          );
          DesktopCuaShutdownResultSchema.safeParse(raw);
        } catch {
          // fall back to tree kill below
        }
      }

      try {
        if (daemon.transportKind === "stdio" && daemon.child?.stdin && !daemon.child.stdin.destroyed) {
          daemon.child.stdin.end();
        }
      } catch {
        // ignore
      }
      try {
        if (daemon.socket && !daemon.socket.destroyed) {
          daemon.socket.end();
        }
      } catch {
        // ignore
      }

      if (!daemon.closed) {
        const closeGraceMs = intentional ? SHUTDOWN_CLOSE_GRACE_MS : 100;
        await Promise.race([daemon.closePromise, sleepUnref(closeGraceMs)]);
      }

      try {
        if (daemon.socket && !daemon.socket.destroyed) {
          daemon.socket.destroy();
        }
      } catch {
        // ignore
      }

      if (daemon.pid) {
        if (daemon.launchViaOpen) {
          // LaunchServices-spawned macOS `.app` helpers are detached from our process tree, so
          // closing/destroying the Unix socket does NOT guarantee the helper process exited
          // (especially on RPC timeout/recycle where `shutdown` could not run). Wait briefly for
          // clean exit on intentional shutdown, then force-terminate via `killProcessTree`.
          if (intentional) {
            const exitDeadline = Date.now() + 250;
            while (Date.now() < exitDeadline && isPidAlive(daemon.pid)) {
              await sleepUnref(25);
            }
          }
          if (isPidAlive(daemon.pid)) {
            await killProcessTree(daemon.pid, 1500);
            const killDeadline = Date.now() + 500;
            while (Date.now() < killDeadline && isPidAlive(daemon.pid)) {
              await sleepUnref(25);
            }
            if (isPidAlive(daemon.pid) && process.platform !== "win32") {
              try {
                process.kill(daemon.pid, "SIGKILL");
              } catch {
                // ignore ESRCH/EPERM
              }
            }
          }
        } else if (!daemon.closed) {
          await killProcessTree(daemon.pid, 1500);
          await Promise.race([daemon.closePromise, sleepUnref(5000)]);
        }
      }

      if (daemon.cleanupSocketPath && daemon.socketPath) {
        try {
          rmSync(daemon.socketPath, { force: true });
        } catch {
          // ignore
        }
        cleanupEmptyManagedTmpSocketDir(daemon.socketPath);
      }
      if (daemon.cleanupSocketDir) {
        try {
          rmSync(daemon.cleanupSocketDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    })();

    daemon.stopPromise = task;
    this.stoppingPromise = task;
    this.activeStopPromises.add(task);
    try {
      await task;
    } finally {
      this.activeStopPromises.delete(task);
      if (this.stoppingPromise === task) {
        this.stoppingPromise = null;
      }
    }
  }
}
