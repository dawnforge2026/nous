import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { OsSandboxKind, Platform } from "@nous/protocol";

const execFileAsync = promisify(execFile);

let cachedLinuxBwrapProbe: { ok: boolean; reason?: string } | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform atomic process-tree termination:
 * - Unix (macOS/Linux): signals the negative process group (-pgid) with SIGTERM -> grace -> SIGKILL.
 * - Windows: invokes `taskkill /PID <pid> /T /F` to terminate the entire child tree.
 */
export async function killProcessTree(pid: number, graceMs = 3000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => undefined);
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await sleep(50);
  }

  if (isProcessAlive(pid)) {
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

  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [""];

  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export interface UnwrappedCommand {
  command: string;
  argsPrefix: string[];
}

/**
 * Unwraps Windows npm/pnpm `.cmd` / `.bat` shims directly into `node <entrypoint.js>`
 * so callers can ALWAYS run `execFile`/`spawn` with `shell: false` (eliminating `cmd.exe`
 * `&` URL truncation and command injection).
 *
 * When `rejectUnwrappedBatch` is true, refuses to execute any `.cmd`/`.bat` file that
 * cannot be unwrapped to a concrete JS entrypoint rather than falling back to `shell: true`.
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

  if (platform === "win32" && /\.(cmd|bat)$/i.test(binPath)) {
    if (existsSync(binPath)) {
      const content = readFileSync(binPath, "utf-8");
      // Standard npm/pnpm/yarn Windows shim patterns: "%_prog%" "%dp0%\node_modules\...\bin.js" %*
      const match =
        /"%(?:~)?dp0%[\\/]([^"\r\n]+\.(?:mjs|cjs|js))"/i.exec(content) ??
        /%(?:~)?dp0%[\\/]([^\s"\r\n]+\.(?:mjs|cjs|js))/i.exec(content);
      if (match?.[1]) {
        const relScript = match[1].replaceAll("\\", "/");
        const scriptPath = resolve(dirname(binPath), relScript);
        if (existsSync(scriptPath)) {
          return {
            command: nodeExecPath,
            argsPrefix: [scriptPath],
          };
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

export function currentPlatform(): Platform {
  if (process.platform === "darwin" || process.platform === "win32") return process.platform;
  return "linux";
}

export function currentArch(): "x64" | "arm64" {
  return process.arch === "arm64" ? "arm64" : "x64";
}

/**
 * Verifies that Linux bubblewrap + socat are installed AND that unprivileged user/net
 * namespaces are actually permitted by the kernel/AppArmor (cached per process).
 */
export function probeLinuxBwrapSandbox(): { ok: boolean; reason?: string } {
  if (cachedLinuxBwrapProbe) return cachedLinuxBwrapProbe;

  const bwrap = findExecutableOnPath("bwrap");
  if (!bwrap) {
    cachedLinuxBwrapProbe = { ok: false, reason: "bubblewrap (bwrap) not installed" };
    return cachedLinuxBwrapProbe;
  }

  const socat = findExecutableOnPath("socat");
  if (!socat) {
    cachedLinuxBwrapProbe = { ok: false, reason: "socat not installed (required by srt on Linux)" };
    return cachedLinuxBwrapProbe;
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
    };
    return cachedLinuxBwrapProbe;
  }

  cachedLinuxBwrapProbe = { ok: true };
  return cachedLinuxBwrapProbe;
}

/**
 * Honestly probes the OS-level sandbox primitive available on the current machine.
 */
export function detectOsSandboxKind(): OsSandboxKind {
  if (process.platform === "darwin") {
    return existsSync("/usr/bin/sandbox-exec") ? "seatbelt" : "none";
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
