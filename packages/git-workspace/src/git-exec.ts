import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { trimIncompleteUtf8Tail } from "./repo-files.js";

const execFileAsync = promisify(execFile);

const DEFAULT_BOUNDED_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_BOUNDED_STDERR_BYTES = 256 * 1024;
const DEFAULT_BOUNDED_TIMEOUT_MS = 30_000;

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
  extraEnv?: Record<string, string>;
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

function terminateGitChild(pid: number | undefined, child: ReturnType<typeof spawn>): void {
  if (process.platform !== "win32" && pid && pid > 0) {
    try {
      process.kill(-pid, "SIGTERM");
      return;
    } catch {
      // fall through
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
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

  const child = spawn("git", args, {
    cwd,
    detached: process.platform !== "win32",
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

  child.stdout.on("data", (chunk: Buffer) => {
    if (truncated) return;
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
      terminateGitChild(child.pid, child);
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= DEFAULT_BOUNDED_STDERR_BYTES) return;
    const remaining = DEFAULT_BOUNDED_STDERR_BYTES - stderrBytes;
    const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
    stderrChunks.push(slice);
    stderrBytes += slice.byteLength;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    terminateGitChild(child.pid, child);
  }, timeoutMs);
  timer.unref?.();

  try {
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      child.once("error", rejectClose);
      child.once("close", (exitCode, sig) => resolveClose({ code: exitCode, signal: sig }));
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
