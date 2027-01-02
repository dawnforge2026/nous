import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { killProcessTree } from "@nous/node-runtimes";
import { resolvePiToolPath } from "../permission-bridge.js";

const DEFAULT_WAIT_MS = 5_000;
const MIN_WAIT_MS = 200;
const MAX_WAIT_MS = 30_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_RING_BUFFER_BYTES = 256 * 1024;
const MAX_SYNC_OUTPUT_CHARS = 32_000;
const DEFAULT_TAIL_CHARS = 4_000;
const MAX_TAIL_CHARS = 65_536;
const MAX_CONCURRENT_RUNNING_TASKS = 32;
const CLOSE_GRACE_MS = 5_000;

export type ManagedTaskStatus = "running" | "completed" | "failed" | "killed" | "timed_out";

/**
 * Bounded UTF-8 tail ring buffer (capped at `maxBytes`) preventing unbounded memory growth
 * for noisy background processes.
 */
class BoundedOutputRing {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncatedBytes = 0;

  constructor(private readonly maxBytes: number = MAX_RING_BUFFER_BYTES) {}

  public append(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8");
    if (buf.length === 0) return;

    if (buf.length >= this.maxBytes) {
      this.truncatedBytes += this.totalBytes + (buf.length - this.maxBytes);
      const tail = Buffer.from(buf.subarray(buf.length - this.maxBytes));
      this.chunks = [tail];
      this.totalBytes = tail.length;
      return;
    }

    this.chunks.push(buf);
    this.totalBytes += buf.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
        this.truncatedBytes += head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
        this.truncatedBytes += overflow;
      }
    }
  }

  public get bufferedBytes(): number {
    return this.totalBytes;
  }

  public get droppedBytes(): number {
    return this.truncatedBytes;
  }

  public tail(maxChars: number): string {
    if (this.totalBytes === 0) return "";
    const text = Buffer.concat(this.chunks, this.totalBytes).toString("utf-8");
    if (text.length <= maxChars) return text;
    return text.slice(text.length - maxChars);
  }
}

interface ManagedTaskEntry {
  taskId: string;
  command: string;
  cwd: string;
  isDaemon: boolean;
  pid: number | null;
  status: ManagedTaskStatus;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  startedAt: number;
  endedAt: number | null;
  output: BoundedOutputRing;
  child: ChildProcess;
  closePromise: Promise<void>;
  timeoutHandle?: ReturnType<typeof setTimeout>;
}

export interface BackgroundTaskSummary {
  taskId: string;
  status: ManagedTaskStatus;
  pid: number | null;
  isDaemon: boolean;
  command: string;
  cwd: string;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  startedAt: number;
  endedAt: number | null;
  bufferedBytes: number;
  droppedBytes: number;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function spawnShellProcess(command: string, cwd: string): ChildProcess {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawn(comspec, ["/d", "/s", "/c", `"${command}"`], {
      cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
      detached: false,
    });
  }

  const shell = "/bin/sh";
  return spawn(shell, ["-c", command], {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
}

async function terminateChildAndAwaitClose(
  child: ChildProcess,
  closePromise: Promise<void>,
  graceMs = 2_000,
): Promise<void> {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0 && child.exitCode === null && child.signalCode === null) {
    try {
      await killProcessTree(pid, graceMs);
    } catch {
      // Fallback: ignore if process already exited between check and signal
    }
  }
  // Always await child "close" (with bounded grace) so Windows releases cwd directory handles
  // cleanly before teardown deletes temp directories (EBUSY invariant).
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_GRACE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Per-session managed background task registry enforcing bounded output memory,
 * cross-OS `killProcessTree` termination, and zero orphan processes on cancel/dispose.
 */
export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, ManagedTaskEntry>();
  private disposed = false;

  public list(): BackgroundTaskSummary[] {
    return [...this.tasks.values()].map((t) => this.toSummary(t));
  }

  public getStatus(
    taskId: string,
    tailChars: number = DEFAULT_TAIL_CHARS,
  ): (BackgroundTaskSummary & { outputTail: string }) | null {
    const entry = this.tasks.get(taskId);
    if (!entry) return null;
    const boundedTail = clampInt(tailChars, DEFAULT_TAIL_CHARS, 100, MAX_TAIL_CHARS);
    return {
      ...this.toSummary(entry),
      outputTail: entry.output.tail(boundedTail),
    };
  }

  public async runCommand(params: {
    command: string;
    cwd: string;
    waitMsBeforeAsync?: number;
    isDaemon?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<
    | {
        mode: "sync";
        status: ManagedTaskStatus;
        exitCode: number | null;
        exitSignal: NodeJS.Signals | null;
        durationMs: number;
        output: string;
      }
    | {
        mode: "async";
        taskId: string;
        status: "running";
        pid: number | null;
        isDaemon: boolean;
        outputPreview: string;
      }
  > {
    if (this.disposed) {
      throw new Error("BackgroundTaskRegistry has been disposed");
    }
    if (params.signal?.aborted) {
      throw new Error("Operation aborted");
    }

    const runningCount = [...this.tasks.values()].filter((t) => t.status === "running").length;
    if (runningCount >= MAX_CONCURRENT_RUNNING_TASKS) {
      throw new Error(
        `Maximum concurrent background tasks (${MAX_CONCURRENT_RUNNING_TASKS}) reached; kill finished or unnecessary tasks first.`,
      );
    }

    const waitMs = clampInt(params.waitMsBeforeAsync, DEFAULT_WAIT_MS, MIN_WAIT_MS, MAX_WAIT_MS);
    const isDaemon = params.isDaemon === true;
    const timeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? clampInt(params.timeoutMs, 0, 500, MAX_TIMEOUT_MS)
        : undefined;

    const child = spawnShellProcess(params.command, params.cwd);
    const output = new BoundedOutputRing(MAX_RING_BUFFER_BYTES);
    const startedAt = Date.now();
    const taskId = `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });

    const entry: ManagedTaskEntry = {
      taskId,
      command: params.command,
      cwd: params.cwd,
      isDaemon,
      pid: typeof child.pid === "number" ? child.pid : null,
      status: "running",
      exitCode: null,
      exitSignal: null,
      startedAt,
      endedAt: null,
      output,
      child,
      closePromise,
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      entry.output.append(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      entry.output.append(chunk);
    });
    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits while stdin is open
    });

    child.once("error", (err) => {
      entry.output.append(`\n[spawn error] ${err.message}\n`);
      if (entry.status === "running") {
        entry.status = "failed";
        entry.endedAt = Date.now();
      }
      if (entry.timeoutHandle) {
        clearTimeout(entry.timeoutHandle);
        entry.timeoutHandle = undefined;
      }
      resolveClose();
    });

    child.once("close", (code, sig) => {
      entry.exitCode = code;
      entry.exitSignal = sig;
      entry.endedAt = Date.now();
      if (entry.status === "running") {
        entry.status = code === 0 ? "completed" : "failed";
      }
      if (entry.timeoutHandle) {
        clearTimeout(entry.timeoutHandle);
        entry.timeoutHandle = undefined;
      }
      resolveClose();
    });

    if (timeoutMs !== undefined) {
      entry.timeoutHandle = setTimeout(() => {
        if (entry.status !== "running") return;
        entry.status = "timed_out";
        entry.output.append(`\n[task timed out after ${timeoutMs}ms]\n`);
        void terminateChildAndAwaitClose(entry.child, entry.closePromise, 1_500);
      }, timeoutMs);
      entry.timeoutHandle.unref?.();
    }

    // Track in registry immediately so concurrent cancel/dispose always reaches this child.
    this.tasks.set(taskId, entry);

    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const outcome = await new Promise<"closed" | "detached" | "aborted">((resolve) => {
      let settled = false;
      const done = (res: "closed" | "detached" | "aborted") => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      void closePromise.then(() => done("closed"));

      waitTimer = setTimeout(() => done("detached"), waitMs);
      waitTimer.unref?.();

      if (params.signal) {
        onAbort = () => done("aborted");
        if (params.signal.aborted) {
          done("aborted");
        } else {
          params.signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });

    if (waitTimer) clearTimeout(waitTimer);
    if (onAbort && params.signal) {
      params.signal.removeEventListener("abort", onAbort);
    }

    if (outcome === "aborted") {
      await this.killTask(taskId);
      throw new Error("Command aborted before completion");
    }

    if (outcome === "closed") {
      // Synchronous completion: remove from background registry to keep list clean.
      this.tasks.delete(taskId);
      return {
        mode: "sync",
        status: entry.status,
        exitCode: entry.exitCode,
        exitSignal: entry.exitSignal,
        durationMs: Math.max(0, (entry.endedAt ?? Date.now()) - entry.startedAt),
        output: entry.output.tail(MAX_SYNC_OUTPUT_CHARS),
      };
    }

    return {
      mode: "async",
      taskId: entry.taskId,
      status: "running",
      pid: entry.pid,
      isDaemon: entry.isDaemon,
      outputPreview: entry.output.tail(2_000),
    };
  }

  public async sendInput(
    taskId: string,
    input: string,
  ): Promise<{ ok: true; taskId: string; bytesWritten: number }> {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      throw new Error(`Unknown background task "${taskId}"`);
    }
    if (entry.status !== "running") {
      throw new Error(`Task "${taskId}" is not running (status: ${entry.status})`);
    }
    const stdin = entry.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(`Task "${taskId}" stdin is closed or not writable`);
    }

    const bytesWritten = Buffer.byteLength(input, "utf-8");
    await new Promise<void>((resolve, reject) => {
      stdin.write(input, "utf-8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    return { ok: true, taskId, bytesWritten };
  }

  public async killTask(taskId: string): Promise<{
    ok: true;
    taskId: string;
    status: ManagedTaskStatus;
    exitCode: number | null;
  }> {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      throw new Error(`Unknown background task "${taskId}"`);
    }
    if (entry.timeoutHandle) {
      clearTimeout(entry.timeoutHandle);
      entry.timeoutHandle = undefined;
    }
    if (entry.status === "running") {
      entry.status = "killed";
    }
    await terminateChildAndAwaitClose(entry.child, entry.closePromise, 2_000);
    if (entry.endedAt === null) {
      entry.endedAt = Date.now();
    }
    return {
      ok: true,
      taskId,
      status: entry.status,
      exitCode: entry.exitCode,
    };
  }

  public async killAll(): Promise<void> {
    const entries = [...this.tasks.values()];
    await Promise.allSettled(
      entries.map(async (entry) => {
        if (entry.timeoutHandle) {
          clearTimeout(entry.timeoutHandle);
          entry.timeoutHandle = undefined;
        }
        if (entry.status === "running") {
          entry.status = "killed";
        }
        await terminateChildAndAwaitClose(entry.child, entry.closePromise, 1_500);
        if (entry.endedAt === null) {
          entry.endedAt = Date.now();
        }
      }),
    );
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.killAll();
    this.tasks.clear();
  }

  private toSummary(entry: ManagedTaskEntry): BackgroundTaskSummary {
    return {
      taskId: entry.taskId,
      status: entry.status,
      pid: entry.pid,
      isDaemon: entry.isDaemon,
      command: entry.command,
      cwd: entry.cwd,
      exitCode: entry.exitCode,
      exitSignal: entry.exitSignal,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      bufferedBytes: entry.output.bufferedBytes,
      droppedBytes: entry.output.droppedBytes,
    };
  }
}

const BASH_BG_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to execute.",
    },
    cwd: {
      type: "string",
      description: "Optional working directory (defaults to session cwd).",
    },
    waitMsBeforeAsync: {
      type: "number",
      description:
        "Milliseconds to wait before detaching into background (default 5000, clamped 200..30000).",
    },
    isDaemon: {
      type: "boolean",
      description: "True for long-running background servers/daemons (default false).",
    },
    timeoutMs: {
      type: "number",
      description: "Optional hard timeout in milliseconds (max 3600000).",
    },
  },
  required: ["command"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const TASK_MANAGE_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "status", "send_input", "kill"],
      description: "Management action to perform.",
    },
    taskId: {
      type: "string",
      description: "Background task ID (required for status, send_input, kill).",
    },
    input: {
      type: "string",
      description: "UTF-8 string to write to task stdin (required for send_input).",
    },
    tailChars: {
      type: "number",
      description: "Maximum trailing characters of output to return for status (default 4000).",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

export interface BackgroundTasksExtensionOptions {
  cwd: string;
  registry: BackgroundTaskRegistry;
}

/**
 * Extension 2: Cross-platform (`macOS · Windows · Linux`) async background task execution
 * (`bash_bg` + `task_manage`) with bounded ring buffer and `killProcessTree` zero-orphan cleanup.
 */
export function createBackgroundTasksExtension(
  options: BackgroundTasksExtensionOptions,
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "bash_bg",
      label: "bash_bg",
      description:
        "Execute a shell command with automatic async detach. If the command finishes within waitMsBeforeAsync (default 5000ms), returns exit code and output synchronously; otherwise detaches into a managed background task and returns a taskId for task_manage.",
      promptSnippet: "Execute a shell command synchronously or detach into a managed background task",
      parameters: BASH_BG_SCHEMA,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        const params = (rawParams ?? {}) as {
          command?: unknown;
          cwd?: unknown;
          waitMsBeforeAsync?: unknown;
          isDaemon?: unknown;
          timeoutMs?: unknown;
        };
        const command = typeof params.command === "string" ? params.command.trim() : "";
        if (!command) {
          throw new Error("bash_bg requires a non-empty command string");
        }
        const baseCwd = ctx?.cwd || options.cwd;
        const resolvedCwd =
          typeof params.cwd === "string" && params.cwd.trim().length > 0
            ? resolvePiToolPath(params.cwd.trim(), baseCwd)
            : baseCwd;

        const result = await options.registry.runCommand({
          command,
          cwd: resolvedCwd,
          waitMsBeforeAsync:
            typeof params.waitMsBeforeAsync === "number" ? params.waitMsBeforeAsync : undefined,
          isDaemon: params.isDaemon === true,
          timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          signal,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: result,
        };
      },
    });

    pi.registerTool({
      name: "task_manage",
      label: "task_manage",
      description:
        "Inspect or control background tasks created by bash_bg: `list` all tasks, check `status` and recent output tail, `send_input` to stdin, or `kill` a task process tree cleanly.",
      promptSnippet: "List, inspect, send stdin to, or terminate managed background tasks",
      parameters: TASK_MANAGE_SCHEMA,
      async execute(
        _toolCallId,
        rawParams,
      ): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> {
        const params = (rawParams ?? {}) as {
          action?: unknown;
          taskId?: unknown;
          input?: unknown;
          tailChars?: unknown;
        };
        const action = typeof params.action === "string" ? params.action.trim().toLowerCase() : "";
        const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";

        if (action === "list") {
          const tasks = options.registry.list();
          return {
            content: [{ type: "text", text: JSON.stringify({ tasks }, null, 2) }],
            details: { tasks },
          };
        }

        if (!taskId) {
          throw new Error(`task_manage action "${action}" requires a taskId`);
        }

        if (action === "status") {
          const tailChars = typeof params.tailChars === "number" ? params.tailChars : DEFAULT_TAIL_CHARS;
          const status = options.registry.getStatus(taskId, tailChars);
          if (!status) {
            throw new Error(`Unknown background task "${taskId}"`);
          }
          return {
            content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
            details: status,
          };
        }

        if (action === "send_input") {
          if (typeof params.input !== "string") {
            throw new Error("task_manage send_input requires a string `input`");
          }
          const res = await options.registry.sendInput(taskId, params.input);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        if (action === "kill") {
          const res = await options.registry.killTask(taskId);
          return {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            details: res,
          };
        }

        throw new Error(
          `Unsupported task_manage action "${action}" (expected list, status, send_input, or kill)`,
        );
      },
    });

    pi.on("session_shutdown", async () => {
      await options.registry.dispose();
    });
  };
}
