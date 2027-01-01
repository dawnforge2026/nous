import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  killProcessTree,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";
import { prepareSandboxedCommand, type SandboxSpec } from "./sandbox.js";

export interface HostExecOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  sandbox?: SandboxSpec | null;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  signal?: AbortSignal;
}

export interface HostExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  sandboxed: boolean;
  durationMs: number;
}

/**
 * Slices up to `limit` bytes from `buf` without cutting in the middle of a multi-byte UTF-8 sequence.
 */
function sliceUtf8BoundarySafe(buf: Buffer, limit: number): Buffer {
  if (buf.byteLength <= limit) return buf;
  if (limit <= 0) return Buffer.alloc(0);

  let end = limit;
  // Walk back over trailing continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) {
    end--;
  }
  if (end === 0) return Buffer.alloc(0);

  // Check if the byte at `end - 1` starts a multi-byte UTF-8 sequence that would be incomplete at `limit`
  const lead = buf[end - 1]!;
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  if (end - 1 + expectedLen > limit) {
    end--;
  }
  return buf.subarray(0, end);
}

/**
 * Native non-interactive streaming command execution (replaces fragile Base64-over-PTY hacks).
 * Guarantees zero PTY truncation, bounded UTF-8-safe buffers, optional OS sandboxing, and zero-orphan process-tree cleanup.
 */
export async function hostExec(opts: HostExecOptions): Promise<HostExecResult> {
  const startedAt = Date.now();
  if (opts.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      sandboxed: false,
      durationMs: 0,
    };
  }

  const maxBytes = opts.maxOutputBytes ?? 2 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 120_000;

  const prepared = opts.sandbox
    ? prepareSandboxedCommand(opts.command, opts.args ?? [], opts.sandbox)
    : {
        executable: opts.command,
        args: opts.args ?? [],
        cleanup: () => undefined,
        sandboxed: false,
      };

  const spawnChild = () => {
    const unwrapped = unwrapWindowsCommandShim(prepared.executable, { rejectUnwrappedBatch: true });
    return spawn(unwrapped.command, [...unwrapped.argsPrefix, ...prepared.args], {
      cwd: opts.cwd,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeSubprocessEnv(process.env, {
        ...unwrapped.extraEnv,
        ...opts.env,
      }),
    });
  };

  let child: ReturnType<typeof spawnChild>;
  try {
    child = spawnChild();
  } catch (err) {
    prepared.cleanup();
    throw err;
  }

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stdoutStreamDecoder = new StringDecoder("utf8");
  const stderrStreamDecoder = new StringDecoder("utf8");
  const stdoutBufDecoder = new StringDecoder("utf8");
  const stderrBufDecoder = new StringDecoder("utf8");
  let timedOut = false;
  let aborted = false;
  const killState: { promise: Promise<void> | null } = { promise: null };

  const triggerKill = () => {
    if (!killState.promise && child.pid) {
      killState.promise = killProcessTree(child.pid, 500);
    }
  };

  const append = (buf: Buffer, kind: "stdout" | "stderr") => {
    if (kind === "stdout") {
      if (opts.onStdout) {
        const text = stdoutStreamDecoder.write(buf);
        if (text) opts.onStdout(text);
      }
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        const slice =
          buf.byteLength <= remaining ? buf : sliceUtf8BoundarySafe(buf, remaining);
        stdout += stdoutBufDecoder.write(slice);
        stdoutBytes += slice.byteLength;
        if (buf.byteLength > remaining) {
          stdoutBytes = maxBytes;
        }
      }
    } else {
      if (opts.onStderr) {
        const text = stderrStreamDecoder.write(buf);
        if (text) opts.onStderr(text);
      }
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes;
        const slice =
          buf.byteLength <= remaining ? buf : sliceUtf8BoundarySafe(buf, remaining);
        stderr += stderrBufDecoder.write(slice);
        stderrBytes += slice.byteLength;
        if (buf.byteLength > remaining) {
          stderrBytes = maxBytes;
        }
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
  child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));

  const onAbort = () => {
    aborted = true;
    triggerKill();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) {
    onAbort();
  }

  const timer = setTimeout(() => {
    timedOut = true;
    triggerKill();
  }, timeoutMs);

  try {
    const { exitCode, signal } = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }>((resolvePromise, rejectPromise) => {
      child.once("error", rejectPromise);
      child.once("close", (code, sig) => resolvePromise({ exitCode: code, signal: sig }));
    });

    const tailOutStream = stdoutStreamDecoder.end();
    if (tailOutStream) opts.onStdout?.(tailOutStream);
    const tailErrStream = stderrStreamDecoder.end();
    if (tailErrStream) opts.onStderr?.(tailErrStream);
    stdout += stdoutBufDecoder.end();
    stderr += stderrBufDecoder.end();

    return {
      exitCode,
      signal,
      stdout,
      stderr,
      timedOut,
      aborted,
      sandboxed: prepared.sandboxed,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    if (killState.promise) {
      await killState.promise.catch(() => undefined);
    }
    prepared.cleanup();
  }
}
