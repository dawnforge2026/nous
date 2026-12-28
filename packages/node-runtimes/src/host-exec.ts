import { spawn } from "node:child_process";
import { killProcessTree, sanitizeSubprocessEnv } from "./platform/process-tree.js";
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
 * Native non-interactive streaming command execution (replaces fragile Base64-over-PTY hacks).
 * Guarantees zero PTY truncation, bounded buffers, optional OS sandboxing, and zero-orphan process-tree cleanup.
 */
export async function hostExec(opts: HostExecOptions): Promise<HostExecResult> {
  const startedAt = Date.now();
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

  const child = spawn(prepared.executable, prepared.args, {
    cwd: opts.cwd,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: sanitizeSubprocessEnv(process.env, opts.env),
  });

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let aborted = false;

  const append = (buf: Buffer, kind: "stdout" | "stderr") => {
    const text = buf.toString("utf-8");
    if (kind === "stdout") {
      opts.onStdout?.(text);
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        stdout += buf.subarray(0, remaining).toString("utf-8");
        stdoutBytes += buf.byteLength;
      }
    } else {
      opts.onStderr?.(text);
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes;
        stderr += buf.subarray(0, remaining).toString("utf-8");
        stderrBytes += buf.byteLength;
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
  child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));

  const onAbort = () => {
    aborted = true;
    if (child.pid) {
      void killProcessTree(child.pid, 500);
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) {
      void killProcessTree(child.pid, 500);
    }
  }, timeoutMs);

  try {
    const { exitCode, signal } = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }>((resolvePromise, rejectPromise) => {
      child.once("error", rejectPromise);
      child.once("close", (code, sig) => resolvePromise({ exitCode: code, signal: sig }));
    });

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
    prepared.cleanup();
  }
}
