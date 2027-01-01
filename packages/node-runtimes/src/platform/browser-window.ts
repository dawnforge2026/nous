import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Platform } from "@nous/protocol";
import {
  currentPlatform,
  findExecutableOnPath,
  sanitizeSubprocessEnv,
} from "./process-tree.js";

const execFileAsync = promisify(execFile);

export interface FocusNativeBrowserWindowOptions {
  platform?: Platform;
  env?: NodeJS.ProcessEnv;
  titleHint?: string;
  pid?: number;
  timeoutMs?: number;
  /** Optional path overrides for deterministic cross-OS unit testing. */
  wmctrlPath?: string | null;
  xdotoolPath?: string | null;
}

export interface FocusNativeBrowserWindowCommandPlan {
  platform: Platform;
  supported: boolean;
  method: string;
  command?: string;
  args?: string[];
  detail?: string;
}

export interface FocusNativeBrowserWindowResult {
  focused: boolean;
  method: string;
  detail?: string;
}

/**
 * Pure cross-platform check determining whether the host has an active graphical desktop session
 * capable of launching headed browser windows without headless-only failure.
 * - Linux: requires `DISPLAY` or `WAYLAND_DISPLAY`
 * - macOS / Windows: desktop graphical sessions are available unless explicitly overridden via
 *   `NOUS_FORCE_NO_DISPLAY=1` (used for deterministic testing).
 */
export function hasGraphicalDesktopSession(
  platform: Platform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NOUS_FORCE_NO_DISPLAY === "1") {
    return false;
  }
  if (platform === "linux") {
    return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
  }
  return true;
}

function sanitizeTitleHint(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/[\r\n\0"']/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function escapeAppleScriptString(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function escapePowerShellSingleQuoted(raw: string): string {
  return raw.replaceAll("'", "''");
}

/**
 * Pure, cross-platform native browser window activation command planner (unit-testable on all 3 OSes).
 * All OS-specific foreground activation logic lives strictly in `packages/node-runtimes/src/platform/`.
 */
export function buildFocusNativeBrowserWindowPlan(
  opts: FocusNativeBrowserWindowOptions = {},
): FocusNativeBrowserWindowCommandPlan {
  const platform = opts.platform ?? currentPlatform();
  const env = opts.env ?? process.env;
  const titleHint = sanitizeTitleHint(opts.titleHint);
  const pid =
    typeof opts.pid === "number" && Number.isInteger(opts.pid) && opts.pid > 0
      ? opts.pid
      : undefined;

  if (platform === "darwin") {
    const scriptLines = [
      'tell application "System Events"',
      ...(pid !== undefined
        ? [
            `  set matchingProcs to (every application process whose unix id is ${pid})`,
            "  if (count of matchingProcs) > 0 then",
            "    set frontmost of item 1 of matchingProcs to true",
            '    return "focused_pid"',
            "  end if",
          ]
        : []),
      '  set targetNames to {"Google Chrome for Testing", "Google Chrome", "Chromium", "Chrome"}',
      "  repeat with appName in targetNames",
      "    if exists application process appName then",
      "      set frontmost of application process appName to true",
      '      return "focused:" & appName',
      "    end if",
      "  end repeat",
      '  set chromeProcs to (every application process whose name contains "Chrome" or name contains "Chromium")',
      "  if (count of chromeProcs) > 0 then",
      "    set frontmost of item 1 of chromeProcs to true",
      '    return "focused_contains"',
      "  end if",
      "end tell",
      ...(titleHint
        ? [`-- titleHint: ${escapeAppleScriptString(titleHint)}`]
        : []),
      'return "not_found"',
    ];
    return {
      platform,
      supported: true,
      method: "osascript",
      command: "osascript",
      args: ["-e", scriptLines.join("\n")],
    };
  }

  if (platform === "win32") {
    const safeTitle = escapePowerShellSingleQuoted(titleHint);
    const pidFilter = pid !== undefined ? `$targetPid = ${pid}; ` : "$targetPid = 0; ";
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class NousWin32Focus { [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); }'",
      `${pidFilter}$titleHint = '${safeTitle}'`,
      "$procs = @()",
      "if ($targetPid -gt 0) { $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { $procs = @($p) } }",
      "if ($procs.Count -eq 0) { $procs = @(Get-Process -Name 'chrome','chromium','msedge' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) }",
      "if ($procs.Count -gt 1 -and $titleHint) { $matched = @($procs | Where-Object { $_.MainWindowTitle -like ('*' + $titleHint + '*') }); if ($matched.Count -gt 0) { $procs = $matched } }",
      "if ($procs.Count -eq 0) { Write-Output 'not_found'; exit 0 }",
      "$hwnd = $procs[0].MainWindowHandle",
      "[void][NousWin32Focus]::ShowWindowAsync($hwnd, 9)",
      "[void][NousWin32Focus]::SetForegroundWindow($hwnd)",
      "Write-Output 'focused'",
    ].join("; ");
    return {
      platform,
      supported: true,
      method: "powershell_win32",
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        psScript,
      ],
    };
  }

  // Linux (X11 / Wayland best-effort)
  if (!hasGraphicalDesktopSession("linux", env)) {
    return {
      platform,
      supported: false,
      method: "none",
      detail: "No graphical display session (DISPLAY/WAYLAND_DISPLAY unset)",
    };
  }

  const wmctrl =
    opts.wmctrlPath !== undefined ? opts.wmctrlPath : findExecutableOnPath("wmctrl");
  if (wmctrl) {
    if (titleHint) {
      return {
        platform,
        supported: true,
        method: "wmctrl",
        command: wmctrl,
        args: ["-a", titleHint],
      };
    }
    return {
      platform,
      supported: true,
      method: "wmctrl",
      command: wmctrl,
      args: ["-xa", "chrome"],
    };
  }

  const xdotool =
    opts.xdotoolPath !== undefined ? opts.xdotoolPath : findExecutableOnPath("xdotool");
  if (xdotool) {
    if (titleHint) {
      return {
        platform,
        supported: true,
        method: "xdotool",
        command: xdotool,
        args: ["search", "--onlyvisible", "--name", titleHint, "windowactivate"],
      };
    }
    return {
      platform,
      supported: true,
      method: "xdotool",
      command: xdotool,
      args: ["search", "--onlyvisible", "--class", "chrome", "windowactivate"],
    };
  }

  return {
    platform,
    supported: false,
    method: "cdp_only",
    detail: "Neither wmctrl nor xdotool is installed; relied on CDP Page.bringToFront",
  };
}

/**
 * Best-effort cross-OS native browser window foreground activation.
 * Never throws on unavailable window managers — returns `{ focused: false, method, detail }`.
 */
export async function focusNativeBrowserWindow(
  opts: FocusNativeBrowserWindowOptions = {},
): Promise<FocusNativeBrowserWindowResult> {
  const plan = buildFocusNativeBrowserWindowPlan(opts);
  if (!plan.supported || !plan.command || !plan.args) {
    return {
      focused: false,
      method: plan.method,
      ...(plan.detail ? { detail: plan.detail } : {}),
    };
  }

  const timeoutMs = Math.max(500, Math.min(15_000, opts.timeoutMs ?? 4_000));
  try {
    const { stdout } = await execFileAsync(plan.command, plan.args, {
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
      env: sanitizeSubprocessEnv(opts.env ?? process.env),
    });
    const out = (stdout ?? "").trim();
    if (out === "not_found") {
      return {
        focused: false,
        method: plan.method,
        detail: "No visible Chrome/Chromium window matched foreground activation",
      };
    }
    return {
      focused: true,
      method: plan.method,
      ...(out ? { detail: out } : {}),
    };
  } catch (err) {
    return {
      focused: false,
      method: plan.method,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
