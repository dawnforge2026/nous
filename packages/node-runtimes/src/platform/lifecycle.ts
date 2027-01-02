import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  HubHealthResponseSchema,
  LifecycleStatusFileSchema,
  type LifecycleAction,
  type LifecyclePhase,
  type LifecycleSourceKind,
  type LifecycleStatusFile,
  type LifecycleTarget,
  type NousProfileConfig,
  type Platform,
} from "@nous/protocol";
import {
  currentPlatform,
  findExecutableOnPath,
  sanitizeSubprocessEnv,
} from "./process-tree.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/dawnforge2026/nous/releases/download";

export const RUNTIME_ROOT_FILES = [
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "binary-manifest.json",
  "README.md",
] as const;

export const RUNTIME_ROOT_DIRS = ["deploy", "skills"] as const;

export type DetachedSpawnStrategy =
  | "systemd-run"
  | "setsid"
  | "node-detached-unix"
  | "macos-detached"
  | "macos-launchctl"
  | "windows-detached"
  | "windows-schtask";

export interface DetachedLifecycleSpawnPlan {
  platform: Platform;
  strategy: DetachedSpawnStrategy;
  command: string;
  args: string[];
  spawnOptions: {
    detached: boolean;
    windowsHide?: boolean;
    cwd: string;
  };
  unitName?: string;
  taskName?: string;
  plistPath?: string;
  plistContent?: string;
  logPath: string;
}

export interface BuildDetachedSpawnSpecOptions {
  operationId: string;
  nodeBin: string;
  cliEntry: string;
  args: string[];
  logPath: string;
  cwd: string;
  platform?: Platform;
  systemdRunPath?: string | null;
  setsidPath?: string | null;
  macosStrategy?: "detached" | "launchctl";
  macosPlistPath?: string;
  uid?: number;
  windowsStrategy?: "detached" | "schtask";
}

export interface DetachedSpawnResult {
  pid?: number;
  strategy: DetachedSpawnStrategy;
  unitName?: string;
  taskName?: string;
  logPath: string;
  plan: DetachedLifecycleSpawnPlan;
}

export interface ServiceControlCommand {
  command: string;
  args: string[];
  label: string;
}

export interface LifecycleServiceController {
  restart(target: LifecycleTarget): Promise<void>;
  stop(target: LifecycleTarget): Promise<void>;
  start(target: LifecycleTarget): Promise<void>;
}

export interface LifecycleBackupManifest {
  schemaVersion: 1;
  operationId: string;
  createdAt: number;
  fromVersion: string;
  targetRef: string;
  dbPath: string;
  dbBackedUp: boolean;
  profileConfigPath: string;
  profileConfigBackedUp: boolean;
  installDir?: string;
  runtimeBackedUp: boolean;
  managedRelativePaths: string[];
  backupDir: string;
}

export interface VerifiedReleaseBundle {
  tag: string;
  assetName: string;
  expectedSha256: string;
  actualSha256: string;
  tarballPath: string;
  extractedDir: string;
}

export interface LifecycleHealthCheckResult {
  healthy: boolean;
  version?: string;
  pid?: number;
  uptimeMs?: number;
  nodesOnline?: number;
  nodesTotal?: number;
  onlineNodeIds?: string[];
  error?: string;
}

export interface LinuxSystemdUnitInspection {
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  execStart: string;
}

export type LinuxSystemdUnitInspector = (
  unit: string,
) => Promise<LinuxSystemdUnitInspection | null>;

export interface ExecuteLifecycleOperationOptions {
  operationId?: string;
  action: LifecycleAction;
  profile: NousProfileConfig;
  profileConfigPath?: string;
  target?: LifecycleTarget;
  fromVersion: string;
  fromRelease?: string;
  fromLocal?: string;
  releaseBaseUrl?: string;
  installDir?: string;
  hubBaseUrl?: string;
  apiToken?: string;
  originSessionId?: string | null;
  originBotId?: string | null;
  healthTimeoutSec?: number;
  pollIntervalMs?: number;
  noRollback?: boolean;
  detached?: boolean;
  strategy?: string;
  nodeBin?: string;
  fetchImpl?: typeof fetch;
  serviceController?: LifecycleServiceController;
  verifyStagedVersion?: (stagedDir: string) => Promise<string>;
  onReportUpdate?: (update: {
    operationId: string;
    status: "pending" | "succeeded" | "rolled_back" | "failed";
    summaryMd?: string | null;
    logPath?: string | null;
    completedAt?: number | null;
    reopenDb?: boolean;
  }) => void | Promise<void>;
}

export interface ExecuteLifecycleOperationResult {
  ok: boolean;
  operationId: string;
  action: LifecycleAction;
  status: "succeeded" | "rolled_back" | "failed";
  phase: LifecyclePhase;
  fromVersion: string;
  targetRef: string;
  currentVersion?: string;
  backupDir?: string;
  logPath: string;
  statusPath: string;
  rolledBack: boolean;
  rollbackVerified?: boolean;
  summaryMd: string;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems without POSIX mode bits
  }
}

function shortOperationSlug(operationId: string): string {
  const cleaned = operationId
    .replace(/^lcr_/, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 12);
  return cleaned || "op";
}

function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapePowerShellSingleQuoted(raw: string): string {
  return raw.replaceAll("'", "''");
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function lifecycleLogFilePath(logsDir: string, operationId: string): string {
  const safeId = basename(operationId.trim());
  return join(resolve(logsDir), `lifecycle-${safeId}.log`);
}

export function lifecycleStatusFilePath(logsDir: string, operationId: string): string {
  const safeId = basename(operationId.trim());
  return join(resolve(logsDir), `lifecycle-${safeId}.status.json`);
}

export function writeLifecycleStatusFile(logsDir: string, status: LifecycleStatusFile): string {
  const validated = LifecycleStatusFileSchema.parse(status);
  const absLogsDir = resolve(logsDir);
  mkdirSync(absLogsDir, { recursive: true });
  const targetPath = lifecycleStatusFilePath(absLogsDir, validated.operationId);
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf-8");
  safeChmod(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  return targetPath;
}

export function readLifecycleStatusFile(
  logsDir: string,
  operationId: string,
): LifecycleStatusFile | null {
  const filePath = lifecycleStatusFilePath(logsDir, operationId);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    const parsed = LifecycleStatusFileSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function listLifecycleStatusFiles(logsDir: string, limit = 50): LifecycleStatusFile[] {
  const absLogsDir = resolve(logsDir);
  if (!existsSync(absLogsDir)) return [];
  const entries = readdirSync(absLogsDir).filter(
    (name) => name.startsWith("lifecycle-") && name.endsWith(".status.json"),
  );
  const out: LifecycleStatusFile[] = [];
  for (const name of entries) {
    try {
      const raw = JSON.parse(readFileSync(join(absLogsDir, name), "utf-8"));
      const parsed = LifecycleStatusFileSchema.safeParse(raw);
      if (parsed.success) {
        out.push(parsed.data);
      }
    } catch {
      // Ignore corrupt/partial files
    }
  }
  out.sort((a, b) => b.startedAt - a.startedAt);
  return out.slice(0, Math.max(1, Math.min(200, Math.trunc(limit))));
}

export function buildMacosTransientLifecyclePlist(opts: {
  label: string;
  nodeBin: string;
  cliEntry: string;
  args: string[];
  cwd: string;
  logPath: string;
}): string {
  const programArgs = [opts.nodeBin, opts.cliEntry, ...opts.args]
    .map((a) => `    <string>${escapeXml(a)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(opts.label)}</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(opts.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${escapeXml(opts.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(opts.logPath)}</string>
</dict>
</plist>
`;
}

/**
 * Probes whether the Linux user systemd bus is live and accepts `systemd-run --user`.
 */
export function probeLinuxUserSystemdAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const systemdRun = findExecutableOnPath("systemd-run");
  const systemctl = findExecutableOnPath("systemctl");
  if (!systemdRun || !systemctl) return false;
  try {
    const res = spawnSync(systemctl, ["--user", "is-system-running"], {
      timeout: 1500,
      encoding: "utf-8",
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: sanitizeSubprocessEnv(process.env),
    });
    const out = (res.stdout ?? "").trim();
    return res.status === 0 || out === "running" || out === "degraded";
  } catch {
    return false;
  }
}

/**
 * Pure, cross-platform detached process-tree escape command builder (unit-testable across all 3 OSes):
 * - Linux: `systemd-run --user --scope --unit=nous-lifecycle-<shortId>` (fallback: `setsid` / detached Node)
 * - macOS: detached independent session/process-group (`setsid` via `detached: true`) or `launchctl` transient job
 * - Windows: detached Win32 `CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS` or one-shot Interactive Scheduled Task
 */
export function buildDetachedLifecycleSpawnSpec(
  opts: BuildDetachedSpawnSpecOptions,
): DetachedLifecycleSpawnPlan {
  const platform = opts.platform ?? currentPlatform();
  const shortId = shortOperationSlug(opts.operationId);

  if (platform === "linux") {
    const unitName = `nous-lifecycle-${shortId}`;
    if (opts.systemdRunPath) {
      return {
        platform,
        strategy: "systemd-run",
        command: opts.systemdRunPath,
        args: [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          `--unit=${unitName}`,
          "--description=Nous Detached Lifecycle Runner",
          "--",
          opts.nodeBin,
          opts.cliEntry,
          ...opts.args,
        ],
        spawnOptions: { detached: true, cwd: opts.cwd },
        unitName,
        logPath: opts.logPath,
      };
    }
    if (opts.setsidPath) {
      return {
        platform,
        strategy: "setsid",
        command: opts.setsidPath,
        args: [opts.nodeBin, opts.cliEntry, ...opts.args],
        spawnOptions: { detached: true, cwd: opts.cwd },
        logPath: opts.logPath,
      };
    }
    return {
      platform,
      strategy: "node-detached-unix",
      command: opts.nodeBin,
      args: [opts.cliEntry, ...opts.args],
      spawnOptions: { detached: true, cwd: opts.cwd },
      logPath: opts.logPath,
    };
  }

  if (platform === "darwin") {
    if (opts.macosStrategy === "launchctl") {
      const label = `dev.nous.lifecycle.${shortId}`;
      const uid = opts.uid ?? process.getuid?.() ?? 501;
      const plistPath = opts.macosPlistPath ?? join(dirname(opts.logPath), `${label}.plist`);
      const plistContent = buildMacosTransientLifecyclePlist({
        label,
        nodeBin: opts.nodeBin,
        cliEntry: opts.cliEntry,
        args: opts.args,
        cwd: opts.cwd,
        logPath: opts.logPath,
      });
      return {
        platform,
        strategy: "macos-launchctl",
        command: "/bin/launchctl",
        args: ["bootstrap", `gui/${uid}`, plistPath],
        spawnOptions: { detached: true, cwd: opts.cwd },
        unitName: label,
        plistPath,
        plistContent,
        logPath: opts.logPath,
      };
    }
    return {
      platform,
      strategy: "macos-detached",
      command: opts.nodeBin,
      args: [opts.cliEntry, ...opts.args],
      spawnOptions: { detached: true, cwd: opts.cwd },
      logPath: opts.logPath,
    };
  }

  // Windows (win32)
  const taskName = `Nous-Lifecycle-${shortId}`;
  if (opts.windowsStrategy === "schtask") {
    const quotedArgs = [opts.cliEntry, ...opts.args].map(quoteWindowsArg).join(" ");
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      `$action = New-ScheduledTaskAction -Execute '${escapePowerShellSingleQuoted(opts.nodeBin)}' -Argument '${escapePowerShellSingleQuoted(quotedArgs)}' -WorkingDirectory '${escapePowerShellSingleQuoted(opts.cwd)}'`,
      "$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited",
      "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew",
      `Register-ScheduledTask -TaskName '${escapePowerShellSingleQuoted(taskName)}' -Action $action -Principal $principal -Settings $settings -Description 'Nous Detached Lifecycle Runner' -Force | Out-Null`,
      `Start-ScheduledTask -TaskName '${escapePowerShellSingleQuoted(taskName)}'`,
    ].join("; ");
    return {
      platform,
      strategy: "windows-schtask",
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      spawnOptions: { detached: true, windowsHide: true, cwd: opts.cwd },
      taskName,
      logPath: opts.logPath,
    };
  }

  return {
    platform,
    strategy: "windows-detached",
    command: opts.nodeBin,
    args: [opts.cliEntry, ...opts.args],
    spawnOptions: { detached: true, windowsHide: true, cwd: opts.cwd },
    taskName,
    logPath: opts.logPath,
  };
}

/**
 * Spawns a detached lifecycle runner process completely outside the caller's process tree,
 * closing stdin and redirecting stdout/stderr to `<profile>/logs/lifecycle-<id>.log`.
 */
export function spawnDetachedLifecycleProcess(opts: {
  operationId: string;
  nodeBin?: string;
  cliEntry: string;
  args: string[];
  logPath: string;
  cwd: string;
  extraEnv?: Record<string, string | undefined>;
  macosStrategy?: "detached" | "launchctl";
  windowsStrategy?: "detached" | "schtask";
  /** Optional test/override for `systemd-run` path on Linux. */
  systemdRunPath?: string | null;
  /** Optional test/override for `setsid` path on Linux. */
  setsidPath?: string | null;
}): DetachedSpawnResult {
  const platform = currentPlatform();
  const nodeBin = opts.nodeBin ?? process.execPath;
  mkdirSync(dirname(opts.logPath), { recursive: true });

  const useLinuxSystemd =
    opts.systemdRunPath !== undefined
      ? Boolean(opts.systemdRunPath)
      : platform === "linux" && probeLinuxUserSystemdAvailable();
  const systemdRunPath =
    opts.systemdRunPath !== undefined
      ? opts.systemdRunPath
      : useLinuxSystemd
        ? findExecutableOnPath("systemd-run")
        : null;
  const setsidPath =
    opts.setsidPath !== undefined
      ? opts.setsidPath
      : platform === "linux"
        ? findExecutableOnPath("setsid")
        : null;

  let plan = buildDetachedLifecycleSpawnSpec({
    operationId: opts.operationId,
    nodeBin,
    cliEntry: opts.cliEntry,
    args: opts.args,
    logPath: opts.logPath,
    cwd: opts.cwd,
    platform,
    systemdRunPath,
    setsidPath,
    macosStrategy: opts.macosStrategy,
    windowsStrategy: opts.windowsStrategy,
  });

  if (plan.plistPath && plan.plistContent) {
    writeFileSync(plan.plistPath, plan.plistContent, "utf-8");
    safeChmod(plan.plistPath, 0o600);
  }

  const buildFallbackPlan = () =>
    buildDetachedLifecycleSpawnSpec({
      operationId: opts.operationId,
      nodeBin,
      cliEntry: opts.cliEntry,
      args: opts.args,
      logPath: opts.logPath,
      cwd: opts.cwd,
      platform,
      systemdRunPath: null,
      setsidPath: null,
      macosStrategy: "detached",
      windowsStrategy: "detached",
    });

  const cleanEnv = sanitizeSubprocessEnv(process.env, opts.extraEnv);

  const launchWithLogFd = (
    spec: DetachedLifecycleSpawnPlan,
    fd: number,
    onAsyncError: (err: Error) => void,
  ) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.spawnOptions.cwd,
      detached: spec.spawnOptions.detached,
      windowsHide: spec.spawnOptions.windowsHide ?? true,
      stdio: ["ignore", fd, fd],
      env: cleanEnv,
      shell: false,
    });
    child.once("error", onAsyncError);
    child.unref();
    return child;
  };

  const launchFallbackAsync = (primaryErr: Error) => {
    try {
      appendFileSync(
        opts.logPath,
        `[${new Date().toISOString()}] detached primary spawn (${plan.strategy}) failed: ${primaryErr.message}; falling back to direct detached node spawn\n`,
        "utf-8",
      );
    } catch {
      // ignore log append errors
    }
    const fallbackPlan = buildFallbackPlan();
    let fallbackFd: number | null = null;
    try {
      fallbackFd = openSync(opts.logPath, "a", 0o600);
      safeChmod(opts.logPath, 0o600);
      launchWithLogFd(fallbackPlan, fallbackFd, (fallbackErr) => {
        try {
          appendFileSync(
            opts.logPath,
            `[${new Date().toISOString()}] detached fallback spawn failed: ${fallbackErr.message}\n`,
            "utf-8",
          );
        } catch {
          // ignore
        }
      });
    } catch (fallbackErr) {
      try {
        appendFileSync(
          opts.logPath,
          `[${new Date().toISOString()}] detached fallback spawn threw: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}\n`,
          "utf-8",
        );
      } catch {
        // ignore
      }
    } finally {
      if (fallbackFd !== null) {
        try {
          closeSync(fallbackFd);
        } catch {
          // ignore
        }
      }
    }
  };

  const logFd = openSync(opts.logPath, "a", 0o600);
  safeChmod(opts.logPath, 0o600);
  try {
    try {
      let fellBack = false;
      const child = launchWithLogFd(plan, logFd, (err) => {
        if (!plan.strategy.endsWith("-detached") && !fellBack) {
          fellBack = true;
          launchFallbackAsync(err);
        } else {
          try {
            appendFileSync(
              opts.logPath,
              `[${new Date().toISOString()}] detached spawn error: ${err.message}\n`,
              "utf-8",
            );
          } catch {
            // ignore
          }
        }
      });
      return {
        pid: child.pid,
        strategy: plan.strategy,
        unitName: plan.unitName,
        taskName: plan.taskName,
        logPath: plan.logPath,
        plan,
      };
    } catch {
      // Synchronous fallback to direct Node detached spawn when systemd-run/setsid/schtask fails to exec
      plan = buildFallbackPlan();
      const child = launchWithLogFd(plan, logFd, (err) => {
        try {
          appendFileSync(
            opts.logPath,
            `[${new Date().toISOString()}] detached fallback spawn error: ${err.message}\n`,
            "utf-8",
          );
        } catch {
          // ignore
        }
      });
      return {
        pid: child.pid,
        strategy: plan.strategy,
        unitName: plan.unitName,
        taskName: plan.taskName,
        logPath: plan.logPath,
        plan,
      };
    }
  } finally {
    closeSync(logFd);
  }
}

/**
 * Pure cross-platform service manager command builder matching Nous's 3-OS deployment templates:
 * - Linux: `systemctl --user restart|stop|start <unit>`
 * - macOS: `launchctl kickstart -k gui/<uid>/<label>` (or `kill SIGTERM` / `kickstart`)
 * - Windows: `schtasks /End /TN <task>` + `schtasks /Run /TN <task>`
 */
export function buildServiceControlPlan(opts: {
  profile: NousProfileConfig;
  target: LifecycleTarget;
  action: "restart" | "stop" | "start";
  platform?: Platform;
  uid?: number;
  serviceNames?: string[];
}): ServiceControlCommand[] {
  const platform = opts.platform ?? currentPlatform();
  const profName = opts.profile.profile;

  if (platform === "linux") {
    const units =
      opts.serviceNames && opts.serviceNames.length > 0
        ? opts.serviceNames
        : opts.target === "hub"
          ? [opts.profile.deployment.linuxUserUnit]
          : opts.target === "node"
            ? [`nous-node@${profName}.service`]
            : [opts.profile.deployment.linuxUserUnit, `nous-node@${profName}.service`];
    return units.map((unit) => ({
      command: "systemctl",
      args: ["--user", opts.action, unit],
      label: unit,
    }));
  }

  if (platform === "darwin") {
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    const base = opts.profile.deployment.macosLaunchAgentLabel;
    const labels =
      opts.serviceNames && opts.serviceNames.length > 0
        ? opts.serviceNames
        : opts.target === "hub"
          ? [`${base}.hub`]
          : opts.target === "node"
            ? [`${base}.node`]
            : [`${base}.hub`, `${base}.node`];
    return labels.map((label) => {
      const targetSpec = `gui/${uid}/${label}`;
      if (opts.action === "stop") {
        return { command: "launchctl", args: ["kill", "SIGTERM", targetSpec], label };
      }
      if (opts.action === "start") {
        return { command: "launchctl", args: ["kickstart", targetSpec], label };
      }
      return { command: "launchctl", args: ["kickstart", "-k", targetSpec], label };
    });
  }

  // Windows Task Scheduler (InteractiveToken tasks — never Session 0 services)
  const taskNames =
    opts.serviceNames && opts.serviceNames.length > 0
      ? opts.serviceNames
      : opts.target === "hub"
        ? [`Nous-hub-${profName}`]
        : opts.target === "node"
          ? [opts.profile.deployment.windowsTaskName]
          : [`Nous-hub-${profName}`, opts.profile.deployment.windowsTaskName];

  const commands: ServiceControlCommand[] = [];
  for (const taskName of taskNames) {
    if (opts.action === "stop" || opts.action === "restart") {
      commands.push({
        command: "schtasks",
        args: ["/End", "/TN", taskName],
        label: `${taskName}:stop`,
      });
    }
    if (opts.action === "start" || opts.action === "restart") {
      commands.push({
        command: "schtasks",
        args: ["/Run", "/TN", taskName],
        label: `${taskName}:start`,
      });
    }
  }
  return commands;
}

const ACTIVE_LINUX_SYSTEMD_STATES = new Set(["active", "activating", "reloading"]);
const MANAGED_LINUX_UNIT_FILE_STATES = new Set([
  "enabled",
  "enabled-runtime",
  "static",
  "linked",
  "linked-runtime",
]);

/**
 * Parses `systemctl --user show -p LoadState -p ActiveState -p SubState -p UnitFileState -p ExecStart <unit>`
 * output into a structured inspection object.
 */
export function parseSystemdShowOutput(
  unit: string,
  stdout: string,
): LinuxSystemdUnitInspection {
  let loadState = "";
  let activeState = "";
  let subState = "";
  let unitFileState = "";
  const execStartLines: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const idx = rawLine.indexOf("=");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const val = rawLine.slice(idx + 1).trim();
    switch (key) {
      case "LoadState":
        loadState = val;
        break;
      case "ActiveState":
        activeState = val;
        break;
      case "SubState":
        subState = val;
        break;
      case "UnitFileState":
        unitFileState = val;
        break;
      case "ExecStart":
        if (val) execStartLines.push(val);
        break;
    }
  }

  return {
    unit,
    loadState,
    activeState,
    subState,
    unitFileState,
    execStart: execStartLines.join("\n"),
  };
}

export function isLinuxSystemdUnitActive(info: LinuxSystemdUnitInspection): boolean {
  return info.loadState === "loaded" && ACTIVE_LINUX_SYSTEMD_STATES.has(info.activeState);
}

/**
 * In systemd, any instantiated template unit (`nous-hub@<profile>.service`) reports
 * `LoadState=loaded` as soon as the `@.service` template exists on disk, even when
 * the instance is `disabled` and `inactive`/`failed`. Require either an active
 * runtime state or an explicitly installed/enabled unit file state.
 */
export function isLinuxSystemdUnitManaged(info: LinuxSystemdUnitInspection): boolean {
  if (info.loadState !== "loaded") return false;
  return (
    ACTIVE_LINUX_SYSTEMD_STATES.has(info.activeState) ||
    MANAGED_LINUX_UNIT_FILE_STATES.has(info.unitFileState)
  );
}

export function isLinuxAllInOneUnit(
  info: LinuxSystemdUnitInspection,
  profileName: string,
): boolean {
  if (info.unit === `nous-all-in-one@${profileName}.service`) {
    return true;
  }
  return /\ball-in-one\b/.test(info.execStart);
}

export async function inspectLinuxSystemdUnit(
  unit: string,
): Promise<LinuxSystemdUnitInspection | null> {
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      [
        "--user",
        "show",
        "-p",
        "LoadState",
        "-p",
        "ActiveState",
        "-p",
        "SubState",
        "-p",
        "UnitFileState",
        "-p",
        "ExecStart",
        unit,
      ],
      { timeout: 5000, env: sanitizeSubprocessEnv(process.env) },
    );
    return parseSystemdShowOutput(unit, stdout);
  } catch {
    return null;
  }
}

export async function detectActiveServiceNames(
  profile: NousProfileConfig,
  target: LifecycleTarget,
  platform: Platform,
  opts: { inspectLinuxUnit?: LinuxSystemdUnitInspector } = {},
): Promise<string[] | undefined> {
  const profName = profile.profile;
  if (platform === "linux") {
    const inspectUnit = opts.inspectLinuxUnit ?? inspectLinuxSystemdUnit;
    const allInOneUnit = `nous-all-in-one@${profName}.service`;
    const profileUnit = `nous-${profName}.service`;
    const configuredUnit = profile.deployment.linuxUserUnit;
    const nodeUnit = `nous-node@${profName}.service`;

    const candidates = Array.from(
      new Set(
        [allInOneUnit, profileUnit, configuredUnit, nodeUnit].filter(
          (u): u is string => typeof u === "string" && u.trim().length > 0,
        ),
      ),
    );

    const managed: LinuxSystemdUnitInspection[] = [];
    for (const unit of candidates) {
      const info = await inspectUnit(unit);
      if (info && isLinuxSystemdUnitManaged(info)) {
        managed.push(info);
      }
    }
    if (managed.length === 0) {
      return undefined;
    }

    const allInOneManaged = managed.filter((info) => isLinuxAllInOneUnit(info, profName));
    const nonAllInOneManaged = managed.filter((info) => !isLinuxAllInOneUnit(info, profName));

    // Prefer an active all-in-one unit unconditionally — it owns both Hub and Node.
    const activeAllInOne = allInOneManaged.find(isLinuxSystemdUnitActive);
    if (activeAllInOne) {
      return [activeAllInOne.unit];
    }

    const hubCandidateSet = new Set([configuredUnit, profileUnit].filter(Boolean));
    const hubManaged = nonAllInOneManaged.filter(
      (info) => info.unit !== nodeUnit && hubCandidateSet.has(info.unit),
    );
    const nodeManaged = nonAllInOneManaged.filter((info) => info.unit === nodeUnit);

    // Prefer currently active split units over an inactive enabled all-in-one unit;
    // otherwise an enabled all-in-one unit owns all targets.
    const hasActiveSplitForTarget =
      target === "hub"
        ? hubManaged.some(isLinuxSystemdUnitActive)
        : target === "node"
          ? nodeManaged.some(isLinuxSystemdUnitActive)
          : hubManaged.some(isLinuxSystemdUnitActive) ||
            nodeManaged.some(isLinuxSystemdUnitActive);

    if (allInOneManaged.length > 0 && !hasActiveSplitForTarget) {
      return [allInOneManaged[0]!.unit];
    }

    const selectedHub =
      hubManaged.find(isLinuxSystemdUnitActive) ??
      hubManaged.find((info) => info.unit === configuredUnit) ??
      hubManaged[0];
    const selectedNode =
      nodeManaged.find(isLinuxSystemdUnitActive) ?? nodeManaged[0];

    const selected: string[] = [];
    if (target === "hub" || target === "all") {
      if (selectedHub) selected.push(selectedHub.unit);
    }
    if (target === "node" || target === "all") {
      if (selectedNode) selected.push(selectedNode.unit);
    }

    return selected.length > 0 ? Array.from(new Set(selected)) : undefined;
  }

  if (platform === "darwin") {
    const uid = process.getuid?.() ?? 501;
    const base = profile.deployment.macosLaunchAgentLabel;
    const candidates =
      target === "hub"
        ? [`${base}.hub`, `${base}.all-in-one`]
        : target === "node"
          ? [`${base}.node`, `${base}.all-in-one`]
          : [`${base}.all-in-one`, `${base}.hub`, `${base}.node`];
    const loaded: string[] = [];
    for (const label of candidates) {
      try {
        await execFileAsync("launchctl", ["print", `gui/${uid}/${label}`], {
          timeout: 5000,
          env: sanitizeSubprocessEnv(process.env),
        });
        loaded.push(label);
      } catch {
        // not loaded
      }
    }
    if (loaded.length > 0) {
      if (target === "all" && loaded.includes(`${base}.all-in-one`)) {
        return [`${base}.all-in-one`];
      }
      return loaded;
    }
    return undefined;
  }

  // Windows
  const candidates =
    target === "hub"
      ? [`Nous-hub-${profName}`, `Nous-all-in-one-${profName}`]
      : target === "node"
        ? [profile.deployment.windowsTaskName, `Nous-node-${profName}`, `Nous-all-in-one-${profName}`]
        : [
            `Nous-all-in-one-${profName}`,
            `Nous-hub-${profName}`,
            profile.deployment.windowsTaskName,
            `Nous-node-${profName}`,
          ];
  const found: string[] = [];
  for (const tn of new Set(candidates)) {
    try {
      await execFileAsync("schtasks", ["/Query", "/TN", tn], {
        timeout: 5000,
        env: sanitizeSubprocessEnv(process.env),
      });
      found.push(tn);
    } catch {
      // task absent
    }
  }
  if (found.length > 0) {
    if (target === "all" && found.includes(`Nous-all-in-one-${profName}`)) {
      return [`Nous-all-in-one-${profName}`];
    }
    return found;
  }
  return undefined;
}

export function createNativeServiceController(
  profile: NousProfileConfig,
  opts: {
    platform?: Platform;
    log?: (msg: string) => void;
    inspectLinuxUnit?: LinuxSystemdUnitInspector;
  } = {},
): LifecycleServiceController {
  const platform = opts.platform ?? currentPlatform();

  const runAction = async (target: LifecycleTarget, action: "restart" | "stop" | "start") => {
    const activeNames = await detectActiveServiceNames(profile, target, platform, {
      inspectLinuxUnit: opts.inspectLinuxUnit,
    });
    const plan = buildServiceControlPlan({
      profile,
      target,
      action,
      platform,
      serviceNames: activeNames,
    });
    for (const step of plan) {
      opts.log?.(`[service:${action}] ${step.command} ${step.args.join(" ")}`);
      try {
        await execFileAsync(step.command, step.args, {
          timeout: 30_000,
          shell: false,
          env: sanitizeSubprocessEnv(process.env),
        });
      } catch (err) {
        // On Windows, `schtasks /End` exits non-zero when task is already stopped; tolerate stop errors during restart
        if (platform === "win32" && step.args.includes("/End")) {
          opts.log?.(
            `[service:${action}] ignoring non-running stop for ${step.label}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        throw err;
      }
      if (platform === "win32" && step.args.includes("/End")) {
        await sleep(500);
      }
    }
  };

  return {
    restart: (target) => runAction(target, "restart"),
    stop: (target) => runAction(target, "stop"),
    start: (target) => runAction(target, "start"),
  };
}

/**
 * Performs an online, WAL-consistent SQLite backup using Node's native `node:sqlite` `backup()`
 * (Node >= 22.16) with an automatic `VACUUM INTO` fallback for Node 22.12–22.15.
 */
export async function backupSqliteOnline(dbPath: string, destPath: string): Promise<void> {
  mkdirSync(dirname(destPath), { recursive: true });
  rmSync(destPath, { force: true });
  const nodeSqlite = await import("node:sqlite");
  const db = new nodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const backupFn = (
      nodeSqlite as unknown as {
        backup?: (source: InstanceType<typeof nodeSqlite.DatabaseSync>, path: string) => Promise<number>;
      }
    ).backup;
    if (typeof backupFn === "function") {
      await backupFn(db, destPath);
    } else {
      const escaped = destPath.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    }
  } finally {
    db.close();
  }
}

/**
 * Collects managed runtime relative paths (matching the official `nous-runtime-<tag>.tar.gz`
 * layout: dist and package.json folders under apps and packages, deploy, skills, and root
 * manifest/package files) — or top-level non-data files for minimal standalone fixtures.
 */
export function collectManagedRuntimeEntries(rootDir: string): string[] {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) return [];

  const entries: string[] = [];
  const hasMonorepoLayout =
    existsSync(join(absRoot, "apps")) || existsSync(join(absRoot, "packages"));

  if (hasMonorepoLayout) {
    for (const file of RUNTIME_ROOT_FILES) {
      if (existsSync(join(absRoot, file))) {
        entries.push(file);
      }
    }
    for (const dir of RUNTIME_ROOT_DIRS) {
      if (existsSync(join(absRoot, dir))) {
        entries.push(dir);
      }
    }
    for (const container of ["packages", "apps"]) {
      const containerPath = join(absRoot, container);
      if (!existsSync(containerPath) || !statSync(containerPath).isDirectory()) continue;
      for (const child of readdirSync(containerPath)) {
        const pkgRoot = join(containerPath, child);
        if (!statSync(pkgRoot).isDirectory()) continue;
        if (existsSync(join(pkgRoot, "package.json"))) {
          entries.push(join(container, child, "package.json"));
        }
        if (existsSync(join(pkgRoot, "dist"))) {
          entries.push(join(container, child, "dist"));
        }
      }
    }
    return entries.sort();
  }

  // Standalone/minimal runtime directory fallback (excludes state/dependency directories)
  const excluded = new Set([
    "node_modules",
    ".git",
    "backups",
    "logs",
    "data",
    "secrets",
    "keys",
    "artifacts",
    "knowledge",
    "browser-profiles",
  ]);
  for (const name of readdirSync(absRoot)) {
    if (excluded.has(name)) continue;
    entries.push(name);
  }
  return entries.sort();
}

export async function createLifecycleBackup(opts: {
  operationId: string;
  profile: NousProfileConfig;
  profileConfigPath?: string;
  fromVersion: string;
  targetRef: string;
  installDir?: string;
  includeRuntime: boolean;
}): Promise<LifecycleBackupManifest> {
  const safeFromVer = opts.fromVersion.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(
    opts.profile.paths.rootDir,
    "backups",
    `pre-lifecycle-${stamp}-${safeFromVer}-${shortOperationSlug(opts.operationId)}`,
  );
  mkdirSync(backupDir, { recursive: true });
  safeChmod(backupDir, 0o700);

  let dbBackedUp = false;
  if (
    opts.profile.paths.dbPath &&
    opts.profile.paths.dbPath !== ":memory:" &&
    existsSync(opts.profile.paths.dbPath)
  ) {
    await backupSqliteOnline(opts.profile.paths.dbPath, join(backupDir, "hub.sqlite"));
    safeChmod(join(backupDir, "hub.sqlite"), 0o600);
    dbBackedUp = true;
  }

  const profileConfigPath =
    opts.profileConfigPath ?? join(opts.profile.paths.rootDir, "profile.json");
  let profileConfigBackedUp = false;
  if (existsSync(profileConfigPath)) {
    copyFileSync(profileConfigPath, join(backupDir, "profile.json"));
    safeChmod(join(backupDir, "profile.json"), 0o600);
    profileConfigBackedUp = true;
  }

  let runtimeBackedUp = false;
  const managedRelativePaths: string[] = [];
  if (opts.includeRuntime && opts.installDir && existsSync(opts.installDir)) {
    const prevRuntimeDir = join(backupDir, "previous-runtime");
    mkdirSync(prevRuntimeDir, { recursive: true });
    const entries = collectManagedRuntimeEntries(opts.installDir);
    for (const rel of entries) {
      const src = join(opts.installDir, rel);
      const dst = join(prevRuntimeDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true, force: true });
      managedRelativePaths.push(rel);
    }
    runtimeBackedUp = managedRelativePaths.length > 0;
  }

  const manifest: LifecycleBackupManifest = {
    schemaVersion: 1,
    operationId: opts.operationId,
    createdAt: Date.now(),
    fromVersion: opts.fromVersion,
    targetRef: opts.targetRef,
    dbPath: opts.profile.paths.dbPath,
    dbBackedUp,
    profileConfigPath,
    profileConfigBackedUp,
    ...(opts.installDir ? { installDir: resolve(opts.installDir) } : {}),
    runtimeBackedUp,
    managedRelativePaths,
    backupDir,
  };
  writeFileSync(
    join(backupDir, "backup-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf-8",
  );
  safeChmod(join(backupDir, "backup-manifest.json"), 0o600);
  return manifest;
}

export function applyStagedRuntimeSwap(stagedDir: string, installDir: string): string[] {
  const absStaged = resolve(stagedDir);
  const absInstall = resolve(installDir);
  mkdirSync(absInstall, { recursive: true });

  const entries = collectManagedRuntimeEntries(absStaged);
  if (entries.length === 0) {
    throw new Error(`No installable runtime artifacts found in staged directory "${absStaged}"`);
  }

  for (const rel of entries) {
    const src = join(absStaged, rel);
    const dst = join(absInstall, rel);
    const st = statSync(src);
    if (st.isDirectory()) {
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true, force: true });
    } else {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
  }
  return entries;
}

export function restoreLifecycleBackup(
  manifest: LifecycleBackupManifest,
  installedRelativePaths: string[] = [],
): void {
  // 1. Restore previous runtime files into installDir (cleaning any new entries added by faulty upgrade)
  if (manifest.runtimeBackedUp && manifest.installDir) {
    const prevRuntimeDir = join(manifest.backupDir, "previous-runtime");
    const pathsToClean = new Set([...manifest.managedRelativePaths, ...installedRelativePaths]);
    for (const rel of pathsToClean) {
      rmSync(join(manifest.installDir, rel), { recursive: true, force: true });
    }
    for (const rel of manifest.managedRelativePaths) {
      const src = join(prevRuntimeDir, rel);
      const dst = join(manifest.installDir, rel);
      if (!existsSync(src)) continue;
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true, force: true });
    }
  }

  // 2. Restore profile.json
  if (manifest.profileConfigBackedUp) {
    const srcCfg = join(manifest.backupDir, "profile.json");
    if (existsSync(srcCfg)) {
      mkdirSync(dirname(manifest.profileConfigPath), { recursive: true });
      copyFileSync(srcCfg, manifest.profileConfigPath);
    }
  }

  // 3. Restore SQLite DB cleanly (MUST remove stale -wal and -shm files so faulty WAL is never replayed!)
  if (manifest.dbBackedUp && manifest.dbPath && manifest.dbPath !== ":memory:") {
    const srcDb = join(manifest.backupDir, "hub.sqlite");
    if (existsSync(srcDb)) {
      mkdirSync(dirname(manifest.dbPath), { recursive: true });
      rmSync(`${manifest.dbPath}-wal`, { force: true });
      rmSync(`${manifest.dbPath}-shm`, { force: true });
      copyFileSync(srcDb, manifest.dbPath);
      safeChmod(manifest.dbPath, 0o600);
    }
  }
}

/**
 * Parses GNU/BSD `SHA256SUMS.txt` format (`<64-hex>  <filename>` or `<64-hex> *<filename>`).
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1]!.toLowerCase();
    const rawName = match[2]!.trim().replace(/^\.\//, "");
    if (rawName) {
      map.set(rawName, digest);
      map.set(basename(rawName), digest);
    }
  }
  return map;
}

export function verifyBufferSha256(data: Buffer, expectedHex: string): {
  ok: boolean;
  expected: string;
  actual: string;
} {
  const expected = expectedHex.trim().toLowerCase();
  const actual = createHash("sha256").update(data).digest("hex").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    return { ok: false, expected, actual };
  }
  const ok = timingSafeEqual(Buffer.from(actual, "utf-8"), Buffer.from(expected, "utf-8"));
  return { ok, expected, actual };
}

export function normalizeReleaseTag(rawTag: string): string {
  const trimmed = rawTag.trim();
  if (!trimmed || /[\s/\\]|\.\./.test(trimmed)) {
    throw new Error(`INVALID_RELEASE_TAG: "${rawTag}" is not a valid release tag`);
  }
  const normalized = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/.test(normalized)) {
    throw new Error(
      `INVALID_RELEASE_TAG: "${rawTag}" must match semantic version tag format (e.g. v0.8.0)`,
    );
  }
  return normalized;
}

function assertSafeReleaseBaseUrl(rawBaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new Error(`INVALID_RELEASE_BASE_URL: "${rawBaseUrl}" is not a valid URL`);
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "https:") {
    return rawBaseUrl.replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && isLoopback) {
    return rawBaseUrl.replace(/\/+$/, "");
  }
  throw new Error(
    `INSECURE_RELEASE_BASE_URL: Refusing non-HTTPS release base URL "${rawBaseUrl}" (http: is permitted only for loopback test servers)`,
  );
}

/**
 * Downloads official release `SHA256SUMS.txt` + `nous-runtime-<tag>.tar.gz`,
 * enforces strict SHA-256 verification (fail-closed BEFORE extraction or install),
 * and extracts into `stagingDir/extracted`.
 */
export async function downloadAndVerifyReleaseBundle(opts: {
  releaseTag: string;
  releaseBaseUrl?: string;
  stagingDir: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<VerifiedReleaseBundle> {
  const tag = normalizeReleaseTag(opts.releaseTag);
  const baseUrl = assertSafeReleaseBaseUrl(opts.releaseBaseUrl ?? DEFAULT_RELEASE_BASE_URL);
  const assetName = `nous-runtime-${tag}.tar.gz`;
  const sumsUrl = `${baseUrl}/${encodeURIComponent(tag)}/SHA256SUMS.txt`;
  const assetUrl = `${baseUrl}/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 60_000;

  const sumsRes = await doFetch(sumsUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!sumsRes.ok) {
    throw new Error(`RELEASE_CHECKSUMS_FETCH_FAILED: HTTP ${sumsRes.status} from ${sumsUrl}`);
  }
  const sumsText = await sumsRes.text();
  const sumsMap = parseSha256Sums(sumsText);
  const expectedSha256 = sumsMap.get(assetName);
  if (!expectedSha256) {
    throw new Error(
      `SHA256_ENTRY_MISSING: SHA256SUMS.txt for ${tag} does not contain checksum for "${assetName}"`,
    );
  }

  const assetRes = await doFetch(assetUrl, { signal: AbortSignal.timeout(Math.max(timeoutMs, 120_000)) });
  if (!assetRes.ok) {
    throw new Error(`RELEASE_ASSET_FETCH_FAILED: HTTP ${assetRes.status} from ${assetUrl}`);
  }
  const assetBytes = Buffer.from(await assetRes.arrayBuffer());
  const verification = verifyBufferSha256(assetBytes, expectedSha256);
  if (!verification.ok) {
    throw new Error(
      `SHA256_MISMATCH: Refusing to install ${assetName}; expected ${verification.expected}, got ${verification.actual}`,
    );
  }

  mkdirSync(opts.stagingDir, { recursive: true });
  const tarballPath = join(opts.stagingDir, assetName);
  const extractedDir = join(opts.stagingDir, "extracted");
  mkdirSync(extractedDir, { recursive: true });
  writeFileSync(tarballPath, assetBytes);

  await execFileAsync("tar", ["-xzf", tarballPath, "-C", extractedDir], {
    timeout: 60_000,
    shell: false,
    env: sanitizeSubprocessEnv(process.env),
  });

  return {
    tag,
    assetName,
    expectedSha256: verification.expected,
    actualSha256: verification.actual,
    tarballPath,
    extractedDir,
  };
}

export function resolveCliEntryInDir(dir: string): string | null {
  const absDir = resolve(dir);
  const candidates = [
    join(absDir, "apps", "cli", "dist", "index.js"),
    join(absDir, "dist", "index.js"),
    join(absDir, "index.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

/**
 * Validates that a staged runtime directory contains a runnable CLI entrypoint
 * that cleanly exits 0 on `--version` BEFORE touching the active installation.
 */
export async function verifyStagedRuntimeVersion(
  stagedDir: string,
  nodeBin: string = process.execPath,
): Promise<string> {
  const cliEntry = resolveCliEntryInDir(stagedDir);
  if (!cliEntry) {
    throw new Error(
      `STAGED_RUNTIME_INVALID: No runnable CLI entrypoint (apps/cli/dist/index.js) found in "${stagedDir}"`,
    );
  }
  try {
    const { stdout, stderr } = await execFileAsync(nodeBin, [cliEntry, "--version"], {
      timeout: 15_000,
      shell: false,
      cwd: stagedDir,
      env: sanitizeSubprocessEnv(process.env),
    });
    const version = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.trim() ?? "";
    if (!version) {
      throw new Error(`STAGED_RUNTIME_INVALID: "${cliEntry} --version" produced empty output`);
    }
    return version;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`STAGED_RUNTIME_VERSION_CHECK_FAILED: ${msg}`);
  }
}

async function prepareLocalSource(opts: {
  fromLocal: string;
  installDir?: string;
  stagingDir: string;
}): Promise<{ sourceDir: string; cleanup: () => Promise<void> }> {
  const candidatePath = resolve(opts.fromLocal);
  if (existsSync(candidatePath) && statSync(candidatePath).isDirectory()) {
    return {
      sourceDir: candidatePath,
      cleanup: async () => undefined,
    };
  }

  // Fallback: treat fromLocal as a Git ref inside installDir
  if (opts.installDir && existsSync(join(opts.installDir, ".git"))) {
    const cleanRef = opts.fromLocal.trim();
    if (!cleanRef || cleanRef.startsWith("-")) {
      throw new Error(
        `INVALID_LOCAL_SOURCE_REF: Git ref "${opts.fromLocal}" must be non-empty and must not start with '-'`,
      );
    }
    try {
      await execFileAsync("git", ["-C", opts.installDir, "rev-parse", "--verify", "--end-of-options", cleanRef], {
        timeout: 10_000,
        shell: false,
        env: sanitizeSubprocessEnv(process.env),
      });
    } catch {
      throw new Error(
        `LOCAL_SOURCE_NOT_FOUND: "${opts.fromLocal}" is neither an existing directory nor a valid Git ref in "${opts.installDir}"`,
      );
    }
    const wtDir = join(opts.stagingDir, "git-ref-worktree");
    mkdirSync(opts.stagingDir, { recursive: true });
    await execFileAsync(
      "git",
      ["-C", opts.installDir, "worktree", "add", "--detach", wtDir, cleanRef],
      {
        timeout: 30_000,
        shell: false,
        env: sanitizeSubprocessEnv(process.env),
      },
    );
    return {
      sourceDir: wtDir,
      cleanup: async () => {
        await execFileAsync(
          "git",
          ["-C", opts.installDir!, "worktree", "remove", "--force", wtDir],
          { timeout: 15_000, shell: false, env: sanitizeSubprocessEnv(process.env) },
        ).catch(() => {
          rmSync(wtDir, { recursive: true, force: true });
        });
      },
    };
  }

  throw new Error(
    `LOCAL_SOURCE_NOT_FOUND: Local upgrade source "${opts.fromLocal}" does not exist`,
  );
}

function parseHubHealthPayload(raw: unknown): LifecycleHealthCheckResult {
  const parsed = HubHealthResponseSchema.safeParse(raw);
  if (parsed.success) {
    return {
      healthy: true,
      version: parsed.data.version,
      pid: parsed.data.pid,
      uptimeMs: parsed.data.uptimeMs,
      nodesOnline: parsed.data.nodes.online,
      nodesTotal: parsed.data.nodes.total,
      onlineNodeIds: parsed.data.nodes.onlineIds,
    };
  }
  // Fallback tolerance if custom mock health endpoint returned { ok: true, version?, pid?, uptimeMs? }
  if (raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === true) {
    const obj = raw as { version?: unknown; pid?: unknown; uptimeMs?: unknown };
    const version = typeof obj.version === "string" ? obj.version : undefined;
    const pid =
      typeof obj.pid === "number" && Number.isInteger(obj.pid) && obj.pid > 0
        ? obj.pid
        : undefined;
    const uptimeMs =
      typeof obj.uptimeMs === "number" && Number.isFinite(obj.uptimeMs) && obj.uptimeMs >= 0
        ? obj.uptimeMs
        : undefined;
    return {
      healthy: true,
      ...(version !== undefined ? { version } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(uptimeMs !== undefined ? { uptimeMs } : {}),
    };
  }
  return {
    healthy: false,
    error: `Invalid /api/v1/health payload: ${JSON.stringify(raw).slice(0, 200)}`,
  };
}

async function probeHubHealthOnce(opts: {
  hubBaseUrl: string;
  apiToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<LifecycleHealthCheckResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(200, Math.min(2000, opts.timeoutMs ?? 1500));
  const base = opts.hubBaseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (opts.apiToken?.trim()) {
    headers.authorization = `Bearer ${opts.apiToken.trim()}`;
  }

  const controller = new AbortController();
  const perReqTimer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(`${base}/api/v1/health`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return { healthy: false, error: `HTTP ${res.status} from /api/v1/health` };
    }
    const raw = await res.json();
    return parseHubHealthPayload(raw);
  } catch (err) {
    return { healthy: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(perReqTimer);
  }
}

export async function pollHubHealth(opts: {
  hubBaseUrl: string;
  apiToken?: string;
  timeoutMs: number;
  pollIntervalMs?: number;
  previousPid?: number;
  fetchImpl?: typeof fetch;
  onAttempt?: (attempt: number, error?: string) => void;
}): Promise<LifecycleHealthCheckResult & { attempts: number }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500);
  const deadline = Date.now() + Math.max(200, opts.timeoutMs);
  const base = opts.hubBaseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (opts.apiToken?.trim()) {
    headers.authorization = `Bearer ${opts.apiToken.trim()}`;
  }

  let attempts = 0;
  let lastError = "Health check timed out";

  while (Date.now() <= deadline) {
    attempts += 1;
    try {
      const controller = new AbortController();
      const perReqTimer = setTimeout(
        () => controller.abort(),
        Math.min(3000, Math.max(300, deadline - Date.now() + 200)),
      );
      try {
        const res = await doFetch(`${base}/api/v1/health`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (res.ok) {
          const raw = await res.json();
          const parsed = parseHubHealthPayload(raw);
          if (parsed.healthy) {
            if (
              opts.previousPid !== undefined &&
              parsed.pid !== undefined &&
              parsed.pid === opts.previousPid
            ) {
              lastError = `Waiting for Hub restart (still serving previous pid ${opts.previousPid})`;
            } else {
              return {
                ...parsed,
                attempts,
              };
            }
          } else {
            lastError = parsed.error ?? "Invalid /api/v1/health payload";
          }
        } else {
          lastError = `HTTP ${res.status} from /api/v1/health`;
        }
      } finally {
        clearTimeout(perReqTimer);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    opts.onAttempt?.(attempts, lastError);
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }

  return {
    healthy: false,
    error: lastError,
    attempts,
  };
}

/**
 * Resolves the active Hub base URL for health polling from a profile config.
 */
export function resolveProfileHealthBaseUrl(profile: NousProfileConfig): string {
  const rawHost = profile.hub.host;
  const host =
    rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]" ? "127.0.0.1" : rawHost;
  return `http://${host}:${profile.hub.port}`;
}

/**
 * Full safe self-lifecycle executor with structured status JSON, online SQLite `.backup()`,
 * strict SHA-256 verification, native service restart, and 30s anti-brick auto-rollback watchdog.
 */
export async function executeLifecycleOperation(
  opts: ExecuteLifecycleOperationOptions,
): Promise<ExecuteLifecycleOperationResult> {
  const operationId = opts.operationId?.trim() || `lcr_${randomUUID()}`;
  const target: LifecycleTarget = opts.target ?? "all";
  const sourceKind: LifecycleSourceKind =
    opts.action === "restart"
      ? "restart_only"
      : opts.fromRelease
        ? "release"
        : "local_dist";
  const targetRef =
    opts.action === "restart"
      ? opts.fromVersion
      : (opts.fromRelease ?? opts.fromLocal ?? opts.fromVersion);
  const healthTimeoutSec = Math.max(1, Math.min(600, Math.trunc(opts.healthTimeoutSec ?? 30)));
  const logsDir = opts.profile.paths.logsDir;
  mkdirSync(logsDir, { recursive: true });
  const logPath = lifecycleLogFilePath(logsDir, operationId);
  const startedAt = Date.now();
  const hubBaseUrl = (opts.hubBaseUrl ?? resolveProfileHealthBaseUrl(opts.profile)).replace(
    /\/+$/,
    "",
  );
  const stagingDir = join(logsDir, `.staging-${shortOperationSlug(operationId)}`);

  const log = (message: string) => {
    const line = `[${new Date().toISOString()}] [${operationId}] ${message}\n`;
    try {
      appendFileSync(logPath, line, "utf-8");
      safeChmod(logPath, 0o600);
    } catch {
      // ignore log append failure
    }
  };

  let statusState: LifecycleStatusFile = {
    operationId,
    action: opts.action,
    profile: opts.profile.profile,
    target,
    sourceKind,
    fromVersion: opts.fromVersion,
    targetRef,
    phase: "preparing",
    runnerPid: process.pid,
    detached: Boolean(opts.detached),
    ...(opts.strategy ? { strategy: opts.strategy } : {}),
    originSessionId: opts.originSessionId ?? null,
    originBotId: opts.originBotId ?? null,
    logPath,
    startedAt,
    updatedAt: startedAt,
  };

  const persistStatus = (patch: Partial<LifecycleStatusFile>): string => {
    statusState = {
      ...statusState,
      ...patch,
      updatedAt: Date.now(),
    };
    return writeLifecycleStatusFile(logsDir, statusState);
  };

  let statusPath = persistStatus({ phase: "preparing" });
  const serviceController =
    opts.serviceController ?? createNativeServiceController(opts.profile, { log });

  log(
    `Starting lifecycle operation action=${opts.action} profile=${opts.profile.profile} target=${target} sourceKind=${sourceKind} from=${opts.fromVersion} targetRef=${targetRef} healthTimeoutSec=${healthTimeoutSec}`,
  );

  let backup: LifecycleBackupManifest | null = null;
  let installedPaths: string[] = [];
  let runtimeSwapped = false;
  let localCleanup: (() => Promise<void>) | null = null;

  const failOperation = async (
    errorMessage: string,
    extra: {
      status?: "failed" | "rolled_back";
      rolledBack?: boolean;
      rollbackReason?: string;
      rollbackVerified?: boolean;
      currentVersion?: string;
    } = {},
  ): Promise<ExecuteLifecycleOperationResult> => {
    const finalStatus = extra.status ?? "failed";
    const completedAt = Date.now();
    const summaryMd =
      finalStatus === "rolled_back"
        ? [
            `Auto-rollback triggered during ${opts.action} (${opts.fromVersion} -> ${targetRef}).`,
            `Failure reason: ${errorMessage}`,
            extra.rollbackVerified
              ? `Restored previous version (${extra.currentVersion ?? opts.fromVersion}) and verified /api/v1/health is green.`
              : `Rollback attempted, but health verification failed.`,
            backup ? `Backup snapshot preserved at: ${backup.backupDir}` : "",
          ]
            .filter(Boolean)
            .join("\n")
        : [
            `Lifecycle ${opts.action} (${opts.fromVersion} -> ${targetRef}) failed.`,
            `Reason: ${errorMessage}`,
            backup ? `Backup snapshot preserved at: ${backup.backupDir}` : "",
          ]
            .filter(Boolean)
            .join("\n");

    log(`Terminal status=${finalStatus}: ${errorMessage}`);
    statusPath = persistStatus({
      phase: finalStatus,
      rolledBack: extra.rolledBack ?? false,
      ...(extra.rollbackReason ? { rollbackReason: extra.rollbackReason } : {}),
      ...(extra.rollbackVerified !== undefined ? { rollbackVerified: extra.rollbackVerified } : {}),
      ...(extra.currentVersion ? { currentVersion: extra.currentVersion } : {}),
      summaryMd,
      error: errorMessage,
      completedAt,
    });

    await opts.onReportUpdate?.({
      operationId,
      status: finalStatus,
      summaryMd,
      logPath,
      completedAt,
      reopenDb: Boolean(extra.rolledBack),
    });

    return {
      ok: false,
      operationId,
      action: opts.action,
      status: finalStatus,
      phase: finalStatus,
      fromVersion: opts.fromVersion,
      targetRef,
      ...(extra.currentVersion ? { currentVersion: extra.currentVersion } : {}),
      ...(backup ? { backupDir: backup.backupDir } : {}),
      logPath,
      statusPath,
      rolledBack: Boolean(extra.rolledBack),
      ...(extra.rollbackVerified !== undefined ? { rollbackVerified: extra.rollbackVerified } : {}),
      summaryMd,
      error: errorMessage,
    };
  };

  try {
    // Validate upgrade inputs BEFORE taking backups or touching disk
    if (opts.action === "upgrade" && Boolean(opts.fromRelease) === Boolean(opts.fromLocal)) {
      return await failOperation("Upgrade requires exactly one of --from-release or --from-local");
    }
    if (opts.action === "upgrade" && !opts.installDir) {
      return await failOperation("Upgrade requires a valid installDir");
    }

    // Phase 1: Stage & verify source artifacts BEFORE modifying active installation!
    let stagedSourceDir: string | null = null;
    let stagedVersion: string | undefined;

    if (opts.action === "upgrade") {
      if (opts.fromRelease) {
        log(`Downloading & verifying release ${opts.fromRelease} (strict SHA-256)...`);
        const verified = await downloadAndVerifyReleaseBundle({
          releaseTag: opts.fromRelease,
          releaseBaseUrl: opts.releaseBaseUrl,
          stagingDir,
          fetchImpl: opts.fetchImpl,
        });
        log(
          `SHA-256 verified for ${verified.assetName}: ${verified.actualSha256}`,
        );
        stagedSourceDir = verified.extractedDir;
      } else if (opts.fromLocal) {
        log(`Preparing local upgrade source: ${opts.fromLocal}`);
        const prepared = await prepareLocalSource({
          fromLocal: opts.fromLocal,
          installDir: opts.installDir,
          stagingDir,
        });
        stagedSourceDir = prepared.sourceDir;
        localCleanup = prepared.cleanup;
      }

      if (stagedSourceDir) {
        const verifyFn =
          opts.verifyStagedVersion ??
          ((dir: string) => verifyStagedRuntimeVersion(dir, opts.nodeBin));
        stagedVersion = await verifyFn(stagedSourceDir);
        log(`Staged runtime passed --version sanity check: ${stagedVersion}`);
      }
    }

    // Phase 2: Online SQLite .backup() + profile.json + previous runtime snapshot
    statusPath = persistStatus({ phase: "backing_up" });
    log("Creating pre-lifecycle backup snapshot...");
    backup = await createLifecycleBackup({
      operationId,
      profile: opts.profile,
      profileConfigPath: opts.profileConfigPath,
      fromVersion: opts.fromVersion,
      targetRef,
      installDir: opts.installDir,
      includeRuntime: opts.action === "upgrade",
    });
    statusPath = persistStatus({ backupDir: backup.backupDir });
    log(
      `Backup complete at ${backup.backupDir} (dbBackedUp=${backup.dbBackedUp}, runtimeBackedUp=${backup.runtimeBackedUp}, entries=${backup.managedRelativePaths.length})`,
    );

    // Phase 3: Install staged runtime into active installDir (upgrades only)
    if (opts.action === "upgrade" && stagedSourceDir && opts.installDir) {
      statusPath = persistStatus({ phase: "installing" });
      log(`Swapping verified runtime from ${stagedSourceDir} into ${opts.installDir}...`);
      installedPaths = applyStagedRuntimeSwap(stagedSourceDir, opts.installDir);
      runtimeSwapped = true;
      log(`Runtime swap complete (${installedPaths.length} managed paths updated).`);
    }

    // Capture pre-restart Hub PID (best-effort) so post-restart health verification
    // ensures the Hub process actually restarted instead of passing against a stale PID.
    let previousPid: number | undefined;
    if (target === "hub" || target === "all") {
      const preHealth = await probeHubHealthOnce({
        hubBaseUrl,
        apiToken: opts.apiToken,
        timeoutMs: Math.min(2000, healthTimeoutSec * 1000),
        fetchImpl: opts.fetchImpl,
      });
      if (preHealth.healthy && preHealth.pid !== undefined) {
        previousPid = preHealth.pid;
        log(
          `Captured pre-restart Hub pid=${previousPid} (version=${preHealth.version ?? "unknown"}).`,
        );
      } else {
        log(
          `Pre-restart Hub health probe did not return a live PID (${preHealth.error ?? "no pid"}); continuing without PID-change gate.`,
        );
      }
    }

    // Phase 4: Restart target service(s)
    statusPath = persistStatus({ phase: "restarting" });
    log(`Restarting service target=${target}...`);
    await serviceController.restart(target);

    // Phase 5: Anti-brick health watchdog polling /api/v1/health
    statusPath = persistStatus({ phase: "verifying" });
    log(
      `Polling ${hubBaseUrl}/api/v1/health for up to ${healthTimeoutSec}s${previousPid !== undefined ? ` (expecting pid != ${previousPid})` : ""}...`,
    );
    const health = await pollHubHealth({
      hubBaseUrl,
      apiToken: opts.apiToken,
      timeoutMs: healthTimeoutSec * 1000,
      pollIntervalMs: opts.pollIntervalMs,
      ...(previousPid !== undefined ? { previousPid } : {}),
      fetchImpl: opts.fetchImpl,
      onAttempt: (attempts, err) => {
        statusPath = persistStatus({
          healthChecksAttempted: attempts,
          ...(err ? { lastHealthError: err } : {}),
        });
      },
    });

    if (health.healthy) {
      const currentVersion = health.version ?? stagedVersion ?? opts.fromVersion;
      const completedAt = Date.now();
      const nodesNote =
        health.nodesTotal !== undefined
          ? `Online nodes: ${health.nodesOnline ?? 0}/${health.nodesTotal}${health.onlineNodeIds && health.onlineNodeIds.length > 0 ? ` (${health.onlineNodeIds.join(", ")})` : ""}.`
          : "";
      const summaryMd = [
        `Lifecycle ${opts.action} succeeded: ${opts.fromVersion} -> ${currentVersion} (targetRef=${targetRef}).`,
        `Health check passed in ${health.attempts} attempt(s).`,
        nodesNote,
        backup ? `Pre-lifecycle backup saved at: ${backup.backupDir}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      log(
        `Health check GREEN (version=${currentVersion}${health.pid !== undefined ? `, pid=${health.pid}` : ""}, attempts=${health.attempts}).`,
      );
      statusPath = persistStatus({
        phase: "succeeded",
        currentVersion,
        healthChecksAttempted: health.attempts,
        rolledBack: false,
        summaryMd,
        completedAt,
      });

      await opts.onReportUpdate?.({
        operationId,
        status: "succeeded",
        summaryMd,
        logPath,
        completedAt,
      });

      return {
        ok: true,
        operationId,
        action: opts.action,
        status: "succeeded",
        phase: "succeeded",
        fromVersion: opts.fromVersion,
        targetRef,
        currentVersion,
        ...(backup ? { backupDir: backup.backupDir } : {}),
        logPath,
        statusPath,
        rolledBack: false,
        summaryMd,
      };
    }

    // Unhealthy / Timeout -> trigger Anti-Brick Rollback for upgrades unless --no-rollback
    const healthErr = `Health check failed after ${health.attempts} attempts (${healthTimeoutSec}s timeout): ${health.error ?? "unknown error"}`;
    if (opts.action === "upgrade" && !opts.noRollback && backup && runtimeSwapped) {
      log(`WATCHDOG ALERT: ${healthErr}. Initiating anti-brick auto-rollback!`);
      statusPath = persistStatus({
        phase: "restarting",
        rolledBack: true,
        rollbackReason: healthErr,
        lastHealthError: health.error,
      });

      try {
        await serviceController.stop(target).catch((stopErr) => {
          log(
            `Rollback stop warning: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`,
          );
        });
        restoreLifecycleBackup(backup, installedPaths);
        log("Restored previous runtime, profile.json, and SQLite snapshot.");

        // Restart restored previous version and verify it comes back healthy!
        await serviceController.restart(target);
        statusPath = persistStatus({ phase: "verifying", rolledBack: true, rollbackReason: healthErr });

        const rollbackHealth = await pollHubHealth({
          hubBaseUrl,
          apiToken: opts.apiToken,
          timeoutMs: healthTimeoutSec * 1000,
          pollIntervalMs: opts.pollIntervalMs,
          fetchImpl: opts.fetchImpl,
        });

        if (rollbackHealth.healthy) {
          return await failOperation(healthErr, {
            status: "rolled_back",
            rolledBack: true,
            rollbackReason: healthErr,
            rollbackVerified: true,
            currentVersion: rollbackHealth.version ?? opts.fromVersion,
          });
        }

        return await failOperation(
          `${healthErr}; rollback health verification also failed: ${rollbackHealth.error ?? "timeout"}`,
          {
            status: "failed",
            rolledBack: true,
            rollbackReason: healthErr,
            rollbackVerified: false,
          },
        );
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        return await failOperation(`${healthErr}; rollback error: ${rbMsg}`, {
          status: "failed",
          rolledBack: true,
          rollbackReason: healthErr,
          rollbackVerified: false,
        });
      }
    }

    return await failOperation(healthErr);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // If failure occurred AFTER swapping runtime, roll back automatically unless --no-rollback
    if (opts.action === "upgrade" && !opts.noRollback && backup && runtimeSwapped) {
      log(`Exception after swap (${errMsg}); attempting anti-brick rollback...`);
      try {
        await serviceController.stop(target).catch(() => undefined);
        restoreLifecycleBackup(backup, installedPaths);
        await serviceController.restart(target);
        const rollbackHealth = await pollHubHealth({
          hubBaseUrl,
          apiToken: opts.apiToken,
          timeoutMs: healthTimeoutSec * 1000,
          pollIntervalMs: opts.pollIntervalMs,
          fetchImpl: opts.fetchImpl,
        });
        return await failOperation(errMsg, {
          status: rollbackHealth.healthy ? "rolled_back" : "failed",
          rolledBack: true,
          rollbackReason: errMsg,
          rollbackVerified: rollbackHealth.healthy,
          currentVersion: rollbackHealth.version ?? opts.fromVersion,
        });
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        return await failOperation(`${errMsg}; rollback error: ${rbMsg}`, {
          status: "failed",
          rolledBack: true,
          rollbackReason: errMsg,
          rollbackVerified: false,
        });
      }
    }
    return await failOperation(errMsg);
  } finally {
    if (localCleanup) {
      await localCleanup().catch(() => undefined);
    }
    rmSync(stagingDir, { recursive: true, force: true });
  }
}
