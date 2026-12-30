import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OsSandboxKind, Platform } from "@nous/protocol";

const execFileAsync = promisify(execFile);
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT_DIR = resolve(MODULE_DIR, "..", "..");
const REPO_ROOT_DIR = resolve(PACKAGE_ROOT_DIR, "..", "..");

const SANDBOX_FAILURE_CACHE_TTL_MS = 60_000;
let cachedLinuxBwrapProbe: { ok: boolean; reason?: string; checkedAt: number } | null = null;
let cachedMacOsSeatbeltProbe: { ok: boolean; checkedAt: number } | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isLinuxZombieProcess(pid: number): boolean {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return false;
    const state = stat.slice(closeIdx + 1).trimStart()[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

/**
 * Cross-platform atomic process-tree termination:
 * - Unix (macOS/Linux): signals the negative process group (-pgid) with SIGTERM -> grace -> SIGKILL,
 *   monitoring the whole process group (`kill(-pid, 0)`) so surviving PGID grandchildren are always
 *   cleaned up even after the group leader exits, while avoiding full grace busy-waits on Linux zombies.
 * - Windows: invokes `taskkill /PID <pid> /T /F` with timeout and `windowsHide: true`.
 */
export async function killProcessTree(pid: number, graceMs = 3000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      timeout: Math.max(graceMs, 5000),
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }

  let signaledGroup = true;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    signaledGroup = false;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (signaledGroup) {
      if (!isProcessGroupAlive(pid)) {
        return;
      }
      if (isLinuxZombieProcess(pid)) {
        // Leader is already defunct (`Z`): avoid waiting the full grace window while still
        // escalating to SIGKILL on `-pid` below to clean up any surviving PGID grandchildren.
        break;
      }
    } else {
      if (!isProcessAlive(pid) || isLinuxZombieProcess(pid)) {
        return;
      }
    }
    await sleep(50);
  }

  if (signaledGroup) {
    if (isProcessGroupAlive(pid)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already exited
        }
      }
    }
  } else if (isProcessAlive(pid) && !isLinuxZombieProcess(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

/**
 * Returns candidate bundled/managed tool bin directories in priority order:
 * 1. Optional caller-supplied `extraDirs`
 * 2. `packages/node-runtimes/node_modules/.bin` (resolved relative to `import.meta.url`)
 * 3. Hoisted/workspace root `node_modules/.bin`
 * 4. `~/.nous/tools/node_modules/.bin` (installed via `nous doctor --sync --install-npm`)
 * 5. `~/.nous/bin`
 * 6. `~/.local/bin`
 */
export function resolveBundledToolBinDirs(
  opts: {
    extraDirs?: string[];
    homeDir?: string;
    onlyExisting?: boolean;
  } = {},
): string[] {
  const home = opts.homeDir ?? homedir();
  const candidates: string[] = [
    ...(opts.extraDirs ?? []),
    join(PACKAGE_ROOT_DIR, "node_modules", ".bin"),
  ];

  // Handle hoisted node_modules/@nous/node-runtimes installs as well as monorepo workspace layout
  if (basename(REPO_ROOT_DIR) === "node_modules") {
    candidates.push(join(REPO_ROOT_DIR, ".bin"));
  }
  candidates.push(
    join(REPO_ROOT_DIR, "node_modules", ".bin"),
    join(home, ".nous", "tools", "node_modules", ".bin"),
    join(home, ".nous", "bin"),
    join(home, ".local", "bin"),
  );

  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const normalized = resolve(dir);
    if (seen.has(normalized)) continue;
    if (opts.onlyExisting && !existsSync(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Resolves a package's CLI entrypoint from its `package.json` `bin` field using
 * `createRequire(import.meta.url)` (compatible with pnpm strict hoisting and standalone bundles).
 */
export function resolveNpmPackageBin(pkgName: string, binName?: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
      bin?: string | Record<string, string>;
    };

    let relBin: string | undefined;
    if (typeof pkgJson.bin === "string") {
      relBin = pkgJson.bin;
    } else if (pkgJson.bin && typeof pkgJson.bin === "object") {
      if (binName) {
        relBin = pkgJson.bin[binName];
      } else {
        const unscoped = pkgName.includes("/") ? pkgName.split("/").pop() : pkgName;
        relBin =
          pkgJson.bin[pkgName] ??
          (unscoped ? pkgJson.bin[unscoped] : undefined) ??
          (Object.keys(pkgJson.bin).length === 1 ? Object.values(pkgJson.bin)[0] : undefined);
      }
    }

    if (!relBin) return null;
    const absBin = resolve(dirname(pkgJsonPath), relBin);
    return isExistingFile(absBin) ? absBin : null;
  } catch {
    return null;
  }
}

/**
 * Searches ONLY the given directories for an executable, respecting Windows PATHEXT.
 */
export function findExecutableInDirs(
  name: string,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): string | null {
  const exts =
    platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [""];

  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves a binary across PATH (plus ~/.local/bin) respecting Windows PATHEXT.
 */
export function findExecutableOnPath(name: string, extraDirs: string[] = []): string | null {
  const pathDirs = [
    ...extraDirs,
    join(homedir(), ".local", "bin"),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
  ];

  return findExecutableInDirs(name, pathDirs);
}

export interface UnwrappedCommand {
  command: string;
  argsPrefix: string[];
  extraEnv?: Record<string, string>;
}

function parseWindowsCmdStaticArgs(rawRemainder: string, baseDir: string): string[] {
  const args: string[] = [];
  const tokenRe = /"([^"\r\n]*)"|([^\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(rawRemainder)) !== null) {
    const token = (m[1] ?? m[2] ?? "").trim();
    if (!token) continue;
    // Stop at batch forwarding args (`%*`, `%1`, etc.) or redirection / command chaining
    if (token === "%*" || /^%(?:~?[0-9]|~?\*)$/.test(token) || /^[&|><]/.test(token)) {
      break;
    }
    const dpMatch = /^%(?:~?dp0%|~dp0)[\\/]*(.+)$/i.exec(token);
    if (dpMatch?.[1]) {
      const rel = dpMatch[1].replaceAll("\\", "/");
      args.push(resolve(baseDir, rel));
    } else {
      args.push(token);
    }
  }
  return args;
}

/**
 * Unwraps Windows npm/pnpm `.cmd` / `.bat` shims AND direct `.js`/`.mjs`/`.cjs` script entrypoints
 * into `{ command: nodeExecPath, argsPrefix: [scriptPath] }` — or `{ command: exePath, argsPrefix: [...] }`
 * when a Windows `.cmd`/`.bat` shim directly invokes an existing `%dp0%`/`%~dp0` native `.exe` binary
 * (including Electron-style `.cmd` shims that invoke an Electron `.exe` with `cli.js`, without
 * mistakenly unwrapping Electron's `cli.js` to plain system `node`) — so callers can ALWAYS run
 * `execFile`/`spawn` with `shell: false` (eliminating `cmd.exe` `&` URL truncation, injection, and
 * Windows `ENOEXEC` errors when executing `.js` bins directly).
 *
 * When `rejectUnwrappedBatch` is true, refuses to execute any `.cmd`/`.bat` file that
 * cannot be unwrapped to a concrete JS entrypoint or native `.exe` binary rather than
 * falling back to `shell: true`.
 */
export function unwrapWindowsCommandShim(
  binPath: string,
  opts: {
    platform?: NodeJS.Platform;
    nodeExecPath?: string;
    rejectUnwrappedBatch?: boolean;
  } = {},
): UnwrappedCommand {
  const platform = opts.platform ?? process.platform;
  const nodeExecPath = opts.nodeExecPath ?? process.execPath;

  if (/\.(?:mjs|cjs|js)$/i.test(binPath)) {
    return {
      command: nodeExecPath,
      argsPrefix: [binPath],
    };
  }

  if (platform === "win32" && /\.(cmd|bat)$/i.test(binPath)) {
    if (existsSync(binPath)) {
      const content = readFileSync(binPath, "utf-8");
      const binDir = dirname(binPath);

      // Official Node.js Windows `npm.cmd` pattern sets `NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js`
      // after `NPM_PREFIX_JS`; match `NPM_CLI_JS` explicitly first so we never unwrap to `npm-prefix.js`.
      const npmCliMatch =
        /^\s*SET\s+"?NPM_CLI_JS=%(?:~?dp0%|~dp0)[\\/]*([^"\r\n]+\.(?:mjs|cjs|js))"?/im.exec(content);
      if (npmCliMatch?.[1]) {
        const relScript = npmCliMatch[1].replaceAll("\\", "/");
        const scriptPath = resolve(binDir, relScript);
        if (isExistingFile(scriptPath)) {
          return {
            command: nodeExecPath,
            argsPrefix: [scriptPath],
          };
        }
      }

      // Detect Electron-style environment flags (e.g. `SET ELECTRON_RUN_AS_NODE=1` in VS Code / AGY `.cmd` shims).
      const electronRunAsNodeMatch = /^\s*SET\s+"?ELECTRON_RUN_AS_NODE=([^"\r\n]*)"?/im.exec(content);
      const hasElectronRunAsNode = Boolean(electronRunAsNodeMatch);
      const electronEnvVal = electronRunAsNodeMatch?.[1]?.trim();

      // Inspect direct execution lines for native `.exe` binaries FIRST (before generic JS regex),
      // so Electron-style `.cmd` shims (`"%~dp0..\App.exe" "%~dp0..\resources\app\out\cli.js" %*`)
      // and native binary npm shims (`"%dp0%\...\claude.exe" %*`) are never mistakenly unwrapped
      // to plain system `node`.
      let sawNonNodeExeInvocation = false;
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmedLine = rawLine.trim();
        if (
          !trimmedLine ||
          /^(?:@?echo\b|rem\b|::|set\b|setlocal\b|endlocal\b|if\b|for\b|goto\b|exit\b|:)/i.test(trimmedLine)
        ) {
          continue;
        }
        // Allow `call "%~dp0..\App.exe" ...` while skipping internal batch label calls (`call :find_dp0`)
        const line = /^call\s+(?!:)/i.test(trimmedLine)
          ? trimmedLine.replace(/^call\s+/i, "").trim()
          : /^call\b/i.test(trimmedLine)
            ? ""
            : trimmedLine;
        if (!line) continue;

        const exeMatch =
          /^"%(?:~?dp0%|~dp0)[\\/]*([^"\r\n]+\.exe)"(?:\s+(.*))?$/i.exec(line) ??
          /^%(?:~?dp0%|~dp0)[\\/]*([^\s"\r\n]+\.exe)(?:\s+(.*))?$/i.exec(line);
        if (exeMatch?.[1]) {
          const relExe = exeMatch[1].replaceAll("\\", "/");
          const exePath = resolve(binDir, relExe);
          const exeBase = (relExe.split("/").pop() ?? "").toLowerCase();
          if (exeBase !== "node.exe") {
            sawNonNodeExeInvocation = true;
            if (isExistingFile(exePath)) {
              const remainder = exeMatch[2] ?? "";
              const staticArgs = parseWindowsCmdStaticArgs(remainder, binDir);
              return {
                command: exePath,
                argsPrefix: staticArgs,
                ...(hasElectronRunAsNode && electronEnvVal
                  ? { extraEnv: { ELECTRON_RUN_AS_NODE: electronEnvVal } }
                  : {}),
              };
            }
          }
        }
      }

      // Standard npm/pnpm/yarn Windows JS shim patterns (ONLY when not an Electron / non-Node `.exe` shim):
      // - npm:  "%_prog%" "%dp0%\node_modules\...\bin.js" %*
      // - pnpm: "%_prog%" "%~dp0\..\pkg\bin\cli.js" %*
      if (!hasElectronRunAsNode && !sawNonNodeExeInvocation) {
        const match =
          /"%(?:~?dp0%|~dp0)[\\/]*([^"\r\n]+\.(?:mjs|cjs|js))"/i.exec(content) ??
          /%(?:~?dp0%|~dp0)[\\/]*([^\s"\r\n]+\.(?:mjs|cjs|js))/i.exec(content);
        if (match?.[1]) {
          const relScript = match[1].replaceAll("\\", "/");
          const scriptPath = resolve(binDir, relScript);
          if (isExistingFile(scriptPath)) {
            return {
              command: nodeExecPath,
              argsPrefix: [scriptPath],
            };
          }
        }
      }
    }
    if (opts.rejectUnwrappedBatch) {
      throw new Error(
        `Refusing to execute non-Node Windows batch shim "${binPath}" via cmd.exe shell; install a Node JS CLI shim or point directly to a native executable.`,
      );
    }
  }

  return { command: binPath, argsPrefix: [] };
}

/**
 * Nous control-plane credentials that MUST NEVER be passed to agent subprocesses,
 * even if explicitly requested via provider `allowlistEnvKeys`.
 */
export const NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS: readonly RegExp[] = [
  /^NOUS_API_TOKEN$/i,
  /^NOUS_NODE_ENROLL_TOKEN$/i,
  /^NOUS_HUB_/i,
  /^NOUS_HMAC_/i,
  /^NOUS_NODE_PRIVATE_KEY/i,
];

const SUBPROCESS_SENSITIVE_ENV_PATTERNS: readonly RegExp[] = [
  // Nous Hub / Node / Channel / Webhook credentials
  ...NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS,
  /^WEBHOOK_SECRET$/i,
  /^FEISHU_/i,
  /^LARK_/i,
  /^TELEGRAM_/i,
  // Git / SCM / Registry tokens
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITLAB_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^NODE_AUTH_TOKEN$/i,
  // Model provider & Cloud API keys / credentials
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^AWS_SECRET/i,
  /^AWS_SESSION_TOKEN$/i,
  /^AWS_ACCESS_KEY_ID$/i,
  /^AZURE_.*(?:SECRET|TOKEN|KEY|PASSWORD)/i,
  /^GCP_.*(?:SECRET|TOKEN|KEY)/i,
  /^CLOUDFLARE_API_TOKEN$/i,
  /^DATABASE_URL$/i,
  // Generic secret naming conventions
  /^API_KEY$/i,
  /^AUTH_TOKEN$/i,
  /^ACCESS_TOKEN$/i,
  /^REFRESH_TOKEN$/i,
  /_SECRET($|_)/i,
  /_TOKEN($|_)/i,
  /_PASSWORD($|_)/i,
  /_PASSWD($|_)/i,
  /_API_KEY($|_)/i,
  /_PRIVATE_KEY($|_)/i,
  /_ACCESS_KEY($|_)/i,
];

export function isSensitiveEnvKey(key: string): boolean {
  return SUBPROCESS_SENSITIVE_ENV_PATTERNS.some((re) => re.test(key));
}

/**
 * Shared subprocess credential isolation layer (AGENTS.md §4.5):
 * Strips the union of Nous Hub/Node tokens, IM secrets, Git/Cloud/LLM keys, and generic
 * `*_SECRET` / `*_TOKEN` / `*_PASSWORD` / `*_API_KEY` / `*_PRIVATE_KEY` variables while
 * preserving safe OS runtime variables (`PATH`, `HOME`, `USERPROFILE`, `LANG`, `DISPLAY`,
 * `TEMP`, `TMP`, `NODE_*`, `AGENT_BROWSER_*`, etc.).
 */
export function sanitizeSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isSensitiveEnvKey(key)) continue;
    clean[key] = value;
  }

  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        delete clean[key];
        continue;
      }
      if (isSensitiveEnvKey(key)) continue;
      clean[key] = value;
    }
  }

  return clean;
}

export function currentPlatform(): Platform {
  if (process.platform === "darwin" || process.platform === "win32") return process.platform;
  return "linux";
}

export function currentArch(): "x64" | "arm64" {
  return process.arch === "arm64" ? "arm64" : "x64";
}

/**
 * Verifies that Linux bubblewrap + socat are installed AND that unprivileged user/net
 * namespaces are actually permitted by the kernel/AppArmor.
 * Successful probes are cached per process; failed probes expire after 60s so transient
 * host changes (e.g. installing bwrap/socat or relaxing AppArmor) recover automatically.
 */
export function probeLinuxBwrapSandbox(): { ok: boolean; reason?: string } {
  const now = Date.now();
  if (
    cachedLinuxBwrapProbe &&
    (cachedLinuxBwrapProbe.ok || now - cachedLinuxBwrapProbe.checkedAt < SANDBOX_FAILURE_CACHE_TTL_MS)
  ) {
    return {
      ok: cachedLinuxBwrapProbe.ok,
      ...(cachedLinuxBwrapProbe.reason ? { reason: cachedLinuxBwrapProbe.reason } : {}),
    };
  }

  const bwrap = findExecutableOnPath("bwrap");
  if (!bwrap) {
    cachedLinuxBwrapProbe = {
      ok: false,
      reason: "bubblewrap (bwrap) not installed",
      checkedAt: now,
    };
    return { ok: false, reason: cachedLinuxBwrapProbe.reason };
  }

  const socat = findExecutableOnPath("socat");
  if (!socat) {
    cachedLinuxBwrapProbe = {
      ok: false,
      reason: "socat not installed (required by srt on Linux)",
      checkedAt: now,
    };
    return { ok: false, reason: cachedLinuxBwrapProbe.reason };
  }

  const probe = spawnSync(
    bwrap,
    ["--unshare-user", "--unshare-net", "--dev-bind", "/", "/", "true"],
    { timeout: 3000, stdio: "ignore" },
  );

  if (probe.status !== 0) {
    cachedLinuxBwrapProbe = {
      ok: false,
      reason:
        "bwrap unprivileged user namespaces blocked by kernel/AppArmor (e.g. Ubuntu 24.04 restrict_unprivileged_userns)",
      checkedAt: now,
    };
    return { ok: false, reason: cachedLinuxBwrapProbe.reason };
  }

  cachedLinuxBwrapProbe = { ok: true, checkedAt: now };
  return { ok: true };
}

function probeMacOsSeatbeltSandbox(): boolean {
  const now = Date.now();
  if (
    cachedMacOsSeatbeltProbe &&
    (cachedMacOsSeatbeltProbe.ok ||
      now - cachedMacOsSeatbeltProbe.checkedAt < SANDBOX_FAILURE_CACHE_TTL_MS)
  ) {
    return cachedMacOsSeatbeltProbe.ok;
  }
  if (!existsSync("/usr/bin/sandbox-exec")) {
    cachedMacOsSeatbeltProbe = { ok: false, checkedAt: now };
    return false;
  }
  const probe = spawnSync(
    "/usr/bin/sandbox-exec",
    ["-p", "(version 1)(allow default)", "/usr/bin/true"],
    { timeout: 3000, stdio: "ignore" },
  );
  const ok = probe.status === 0;
  cachedMacOsSeatbeltProbe = { ok, checkedAt: now };
  return ok;
}

/**
 * Honestly probes the OS-level sandbox primitive available on the current machine.
 */
export function detectOsSandboxKind(): OsSandboxKind {
  if (process.platform === "darwin") {
    return probeMacOsSeatbeltSandbox() ? "seatbelt" : "none";
  }
  if (process.platform === "linux") {
    return probeLinuxBwrapSandbox().ok ? "bwrap" : "none";
  }
  if (process.platform === "win32") {
    // Windows srt alpha does NOT support Session 0 services; only report alpha when explicitly enabled
    return process.env.NOUS_ENABLE_WIN_SRT === "1" ? "windows-alpha" : "none";
  }
  return "none";
}
