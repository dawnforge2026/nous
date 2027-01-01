import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { promisify } from "node:util";
import { trimIncompleteUtf8Tail } from "./repo-files.js";

const execFileAsync = promisify(execFile);

const DEFAULT_BOUNDED_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_BOUNDED_STDERR_BYTES = 256 * 1024;
const DEFAULT_BOUNDED_TIMEOUT_MS = 30_000;
export const DEFAULT_TERMINATE_GRACE_MS = 2_000;

const GIT_SENSITIVE_ENV_PATTERNS: readonly RegExp[] = [
  /^NOUS_API_TOKEN$/i,
  /^NOUS_NODE_ENROLL_TOKEN$/i,
  /^NOUS_HUB_/i,
  /^NOUS_HMAC_/i,
  /^NOUS_NODE_PRIVATE_KEY/i,
  /^WEBHOOK_SECRET$/i,
  /^FEISHU_/i,
  /^LARK_/i,
  /^TELEGRAM_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITLAB_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^NODE_AUTH_TOKEN$/i,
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

export function buildSanitizedGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (GIT_SENSITIVE_ENV_PATTERNS.some((re) => re.test(key))) continue;
    clean[key] = value;
  }
  clean.GIT_TERMINAL_PROMPT = "0";
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) continue;
      clean[key] = value;
    }
  }
  return clean;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export interface GitBoundedExecOptions {
  maxOutputBytes?: number;
  timeoutMs?: number;
  terminateGraceMs?: number;
  extraEnv?: Record<string, string>;
}

export interface TerminableGitChild {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface SpawnedKillerProcess {
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  unref?: () => unknown;
}

export interface TerminateGitChildOptions {
  graceMs?: number;
  platform?: NodeJS.Platform;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => SpawnedKillerProcess;
  killFn?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
}

export interface GitBoundedExecResult extends GitExecResult {
  truncated: boolean;
}

/**
 * Validates that a Git ref/branch name cannot inject CLI flags or path/range traversal.
 * Rejects empty values, leading `-`, NUL/control bytes, whitespace/newlines, `..`,
 * `:`, `\`, `@{`, leading/trailing `/`, `//`, and `.lock` suffixes.
 */
export function assertSafeGitRef(ref: string, label = "git ref"): string {
  if (typeof ref !== "string") {
    throw new Error(`Invalid ${label}: expected a string`);
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: must not be empty`);
  }
  if (ref !== trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: must not contain whitespace, newlines, or control characters`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${label} "${trimmed}": must not start with "-"`);
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`Invalid ${label} "${trimmed}": contains disallowed ref syntax or traversal pattern`);
  }
  return trimmed;
}

/**
 * Validates optional `paths` and `excludePatterns` and produces Git pathspec arguments
 * safe to append after `--`.
 */
export function buildGitPathspecs(opts?: {
  paths?: string[];
  excludePatterns?: string[];
}): string[] {
  const specs: string[] = [];
  for (const raw of opts?.paths ?? []) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith("-") || trimmed.startsWith(":")) {
      throw new Error(`Invalid git pathspec "${raw}"`);
    }
    const normalized = trimmed.replaceAll("\\", "/");
    if (normalized.split("/").some((seg) => seg === "..")) {
      throw new Error(`Invalid git pathspec "${raw}": path traversal is not allowed`);
    }
    specs.push(normalized);
  }
  for (const raw of opts?.excludePatterns ?? []) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new Error(`Invalid git exclude pattern "${raw}"`);
    }
    const pattern = trimmed.startsWith(":(exclude)")
      ? trimmed
      : `:(exclude)${trimmed.replace(/^:!+/, "")}`;
    specs.push(pattern);
  }
  return specs;
}

const GIT_LOCK_RETRY_DELAYS_MS = [100, 300] as const;
const TRANSIENT_GIT_LOCK_ERROR_RE =
  /\.git[/\\](?:[^'"\r\n]*[/\\])?index\.lock|index\.lock\b|unable to create '[^']*\.lock'|cannot lock ref\b/i;

export function isTransientGitLockError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: unknown; stderr?: unknown; stdout?: unknown };
  const combined = [e.message, e.stderr, e.stdout]
    .filter((v): v is string => typeof v === "string")
    .join("\n");
  return TRANSIENT_GIT_LOCK_ERROR_RE.test(combined);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<GitExecResult> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { stdout, stderr } = await execFileAsync("git", args, {
        cwd,
        maxBuffer: 32 * 1024 * 1024,
        env: buildSanitizedGitEnv(extraEnv),
      });
      return { stdout, stderr };
    } catch (err) {
      const delayMs = GIT_LOCK_RETRY_DELAYS_MS[attempt];
      if (delayMs !== undefined && isTransientGitLockError(err)) {
        await sleepMs(delayMs);
        continue;
      }
      throw err;
    }
  }
}

function isChildExited(child: TerminableGitChild): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function safeKillChild(child: TerminableGitChild, signal?: NodeJS.Signals): void {
  try {
    if (signal !== undefined) {
      child.kill(signal);
    } else {
      child.kill();
    }
  } catch {
    // Child already exited or cannot be signaled
  }
}

/**
 * Cross-platform process-tree termination for spawned Git children:
 * - Windows (`win32`): terminates the full process tree via `taskkill /T /F /PID <pid>`
 *   (with `stdio: "ignore"` and `windowsHide: true`), falling back to `child.kill()` if
 *   `pid` is unavailable or `taskkill` fails to spawn / exits non-zero.
 * - POSIX: sends `SIGTERM` to the detached process group (`-pid`, falling back to `child.kill("SIGTERM")`)
 *   and schedules an `.unref()`'d `SIGKILL` escalation after `graceMs` that is cancelled
 *   immediately on child `"exit"` or `"close"` so timers never leak and recycled PIDs are never signaled.
 */
export function terminateGitChild(
  pid: number | undefined,
  child: TerminableGitChild,
  opts: TerminateGitChildOptions = {},
): void {
  if (isChildExited(child)) {
    return;
  }

  const platform = opts.platform ?? process.platform;

  if (platform === "win32") {
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
      const spawnFn = opts.spawnFn ?? spawn;
      try {
        const killer = spawnFn("taskkill", ["/T", "/F", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
        let fellBack = false;
        const fallbackKill = (): void => {
          if (fellBack || isChildExited(child)) return;
          fellBack = true;
          safeKillChild(child);
        };
        killer.once("error", fallbackKill);
        killer.once("exit", (code) => {
          if (code !== 0) {
            fallbackKill();
          }
        });
        killer.unref?.();
        return;
      } catch {
        // taskkill failed to spawn synchronously — fall back to child.kill()
      }
    }
    safeKillChild(child);
    return;
  }

  const killFn = opts.killFn ?? process.kill;
  const sendPosixSignal = (signal: NodeJS.Signals): void => {
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
      try {
        killFn(-pid, signal);
        return;
      } catch {
        // Process group may not exist (e.g. non-detached) — fall back to child.kill()
      }
    }
    safeKillChild(child, signal);
  };

  let settled = false;
  let escalationTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (settled) return;
    settled = true;
    if (escalationTimer !== undefined) {
      clearTimeout(escalationTimer);
      escalationTimer = undefined;
    }
    child.off("exit", cleanup);
    child.off("close", cleanup);
  };

  child.once("exit", cleanup);
  child.once("close", cleanup);

  sendPosixSignal("SIGTERM");

  if (settled || isChildExited(child)) {
    cleanup();
    return;
  }

  const graceMs = Math.max(0, Math.trunc(opts.graceMs ?? DEFAULT_TERMINATE_GRACE_MS));
  escalationTimer = setTimeout(() => {
    escalationTimer = undefined;
    if (settled || isChildExited(child)) {
      cleanup();
      return;
    }
    sendPosixSignal("SIGKILL");
    cleanup();
  }, graceMs);
  escalationTimer.unref?.();
}

/**
 * Streaming bounded Git runner using `spawn` with strict output byte cap, UTF-8 boundary-safe
 * truncation, default 30s timeout, and sanitized environment — prevents `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`
 * crashes on massive diffs.
 */
export async function runGitBounded(
  cwd: string,
  args: string[],
  opts: GitBoundedExecOptions = {},
): Promise<GitBoundedExecResult> {
  const maxOutputBytes = Math.max(1, Math.trunc(opts.maxOutputBytes ?? DEFAULT_BOUNDED_MAX_OUTPUT_BYTES));
  const timeoutMs = Math.max(100, Math.trunc(opts.timeoutMs ?? DEFAULT_BOUNDED_TIMEOUT_MS));
  const terminateOpts: TerminateGitChildOptions =
    opts.terminateGraceMs !== undefined ? { graceMs: opts.terminateGraceMs } : {};

  const child = spawn("git", args, {
    cwd,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: buildSanitizedGitEnv(opts.extraEnv),
  });

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  let truncated = false;
  let timedOut = false;
  let terminatedForCap = false;
  let terminating = false;

  const requestTermination = (): void => {
    if (terminating) return;
    terminating = true;
    terminateGitChild(child.pid, child, terminateOpts);
  };

  const timer = setTimeout(() => {
    if (terminatedForCap) return;
    timedOut = true;
    requestTermination();
  }, timeoutMs);
  timer.unref?.();

  child.stdout.on("data", (chunk: Buffer) => {
    if (truncated || timedOut) return;
    const remaining = maxOutputBytes - stdoutBytes;
    if (chunk.byteLength <= remaining) {
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.byteLength;
    } else {
      if (remaining > 0) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
      }
      truncated = true;
      terminatedForCap = true;
      clearTimeout(timer);
      requestTermination();
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= DEFAULT_BOUNDED_STDERR_BYTES) return;
    const remaining = DEFAULT_BOUNDED_STDERR_BYTES - stderrBytes;
    const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
    stderrChunks.push(slice);
    stderrBytes += slice.byteLength;
  });

  try {
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const onError = (err: Error): void => {
        child.off("close", onClose);
        rejectClose(err);
      };
      const onClose = (exitCode: number | null, sig: NodeJS.Signals | null): void => {
        child.off("error", onError);
        resolveClose({ code: exitCode, signal: sig });
      };
      child.once("error", onError);
      child.once("close", onClose);
    });

    const rawStdoutBuf = Buffer.concat(stdoutChunks, stdoutBytes);
    const safeStdoutBuf = truncated ? trimIncompleteUtf8Tail(rawStdoutBuf) : rawStdoutBuf;
    const stdout = safeStdoutBuf.toString("utf-8");
    const stderr = Buffer.concat(stderrChunks, stderrBytes).toString("utf-8");

    if (timedOut) {
      const err = new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`);
      (err as NodeJS.ErrnoException).code = "ETIMEDOUT";
      throw err;
    }

    if (!terminatedForCap && code !== 0) {
      const err = new Error(
        `git ${args.join(" ")} failed (${code ?? signal ?? "unknown"}): ${stderr.trim() || stdout.trim()}`,
      );
      if (code !== null) {
        (err as { code?: number }).code = code;
      }
      throw err;
    }

    return { stdout, stderr, truncated };
  } finally {
    clearTimeout(timer);
  }
}
