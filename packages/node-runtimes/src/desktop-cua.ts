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
  DesktopCuaHelperResponseSchema,
  DesktopCuaPolicySchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaShutdownResultSchema,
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
  type DesktopCuaHelperMethod,
  type DesktopCuaHelperRequest,
  type DesktopCuaOperation,
  type DesktopCuaPolicy,
  type DesktopCuaPolicyDecision,
  type DesktopCuaPreflightParams,
  type DesktopCuaPreflightResult,
  type DesktopCuaProvider,
  type DesktopCuaScreenshotParams,
  type DesktopCuaScreenshotResult,
  type DesktopCuaSensitiveCategory,
  type DesktopCuaSnapshotParams,
  type DesktopCuaSnapshotResult,
  type DesktopCuaTreeDiff,
  type DesktopCuaVerifiedAppIdentity,
  type DesktopCuaWindowsParams,
  type DesktopCuaWindowsResult,
} from "@nous/protocol";
import { redactBrowserText } from "./browser-bridge.js";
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
  updatedAt: number;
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
  private nextDaemonId = 0;
  private nextRpcId = 0;
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly windowCache = new Map<string, CachedWindowEntry>();
  private readonly windowLocks = new Map<string, Promise<void>>();
  private crashTimestamps: number[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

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

    return this.withWindowLock(parsed.windowId, async () => {
      let raw: unknown;
      try {
        raw = await this.callHelper("snapshot", parsed);
      } catch (err) {
        if (err instanceof DesktopCuaError && err.code === "WINDOW_NOT_FOUND") {
          this.windowCache.delete(parsed.windowId);
        }
        throw err;
      }

      const result = DesktopCuaSnapshotResultSchema.parse(raw);
      const effectiveApp = mergeVerifiedSameProcessIdentity(targetWindow.app, result.app);
      const postEval = evaluateDesktopCuaPolicy(this.policy, effectiveApp, "read");
      if (!postEval.allowed || postEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          postEval.reason ?? "APP_DENYLISTED",
          `Desktop CUA snapshot blocked for "${effectiveApp.appId}"`,
          { windowId: parsed.windowId, appId: effectiveApp.appId },
        );
      }

      const scrubbed = scrubDesktopCuaSnapshot({
        ...result,
        app: effectiveApp,
      });
      this.windowCache.set(scrubbed.windowId, {
        windowId: scrubbed.windowId,
        app: scrubbed.app,
        title: targetWindow.title,
        updatedAt: Date.now(),
      });
      return scrubbed;
    });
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

    const effectiveMaxWidth = Math.min(
      parsed.maxWidth ?? this.policy.maxScreenshotWidth,
      this.policy.maxScreenshotWidth,
    );
    const requestParams = {
      ...parsed,
      maxWidth: effectiveMaxWidth,
    };

    return this.withWindowLock(parsed.windowId, async () => {
      let raw: unknown;
      try {
        raw = await this.callHelper("screenshot", requestParams);
      } catch (err) {
        if (err instanceof DesktopCuaError && err.code === "WINDOW_NOT_FOUND") {
          this.windowCache.delete(parsed.windowId);
        }
        throw err;
      }

      const result = DesktopCuaScreenshotResultSchema.parse(raw);
      const effectiveApp = mergeVerifiedSameProcessIdentity(targetWindow.app, result.app);
      const postEval = evaluateDesktopCuaPolicy(this.policy, effectiveApp, "screenshot");
      if (!postEval.allowed || postEval.policyDecision === "deny") {
        throw new DesktopCuaError(
          postEval.reason ?? "APP_DENYLISTED",
          `Desktop CUA screenshot blocked for "${effectiveApp.appId}"`,
          { windowId: parsed.windowId, appId: effectiveApp.appId },
        );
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
        updatedAt: Date.now(),
      });

      return {
        ...result,
        app: enrichedApp,
      };
    });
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

    const isSensitiveInputAction =
      effectiveParams.action === "type_text" || effectiveParams.action === "set_value";
    const sensitiveInput = isSensitiveInputAction ? effectiveParams.text : undefined;

    return this.withWindowLock(lockKey, async () => {
      try {
        const raw = await this.callHelper("action", effectiveParams);
        const result = DesktopCuaActionResultSchema.parse(raw);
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

    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new DesktopCuaError("HELPER_UNAVAILABLE", "DesktopCuaBridge disposed"));
    }

    this.windowCache.clear();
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

    if (socketToken) {
      try {
        await this.sendRpcOverDaemon(daemon, "auth", { token: socketToken }, 5_000);
      } catch (err) {
        await this.stopDaemon(daemon, "Desktop CUA socket auth failed");
        if (err instanceof DesktopCuaError) throw err;
        throw new DesktopCuaError("PERMISSION_DENIED", "Desktop CUA socket authentication failed");
      }
    }

    // For LaunchServices-spawned `.app` helpers, capture the actual helper PID via `ping`
    // so graceful shutdown always has a reliable PID fallback if the shutdown RPC ever stalls.
    if (launchViaOpen && daemon.pid === null) {
      try {
        const pingRaw = await this.sendRpcOverDaemon(daemon, "ping", {}, 2_000);
        if (
          pingRaw &&
          typeof pingRaw === "object" &&
          "pid" in pingRaw &&
          typeof (pingRaw as { pid?: unknown }).pid === "number" &&
          Number.isInteger((pingRaw as { pid: number }).pid) &&
          (pingRaw as { pid: number }).pid > 0
        ) {
          daemon.pid = (pingRaw as { pid: number }).pid;
        }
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
        await Promise.race([daemon.closePromise, sleepUnref(SHUTDOWN_CLOSE_GRACE_MS)]);
      }

      try {
        if (daemon.socket && !daemon.socket.destroyed) {
          daemon.socket.destroy();
        }
      } catch {
        // ignore
      }

      if (daemon.pid) {
        if (!daemon.closed) {
          await killProcessTree(daemon.pid, 1500);
          await Promise.race([daemon.closePromise, sleepUnref(5000)]);
        } else if (daemon.launchViaOpen) {
          // For LaunchServices-spawned helpers, socket closure does not guarantee process exit if
          // shutdown RPC failed or stalled; verify PID exited and fall back to terminating it.
          const exitDeadline = Date.now() + 250;
          while (Date.now() < exitDeadline && isPidAlive(daemon.pid)) {
            await sleepUnref(25);
          }
          if (isPidAlive(daemon.pid)) {
            await killProcessTree(daemon.pid, 1500);
          }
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

    this.stoppingPromise = task;
    try {
      await task;
    } finally {
      if (this.stoppingPromise === task) {
        this.stoppingPromise = null;
      }
    }
  }
}
