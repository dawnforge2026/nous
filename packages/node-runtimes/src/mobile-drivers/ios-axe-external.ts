import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { MobileCuaError } from "../mobile-cua-error.js";
import { findExecutableOnPath, killProcessTree } from "../platform/process-tree.js";
import { buildSanitizedMobileDriverEnv, terminateChildProcessSafely } from "./shared.js";

export const DEFAULT_AXE_IDLE_TTL_MS = 60_000;
export const DEFAULT_AXE_REQUEST_TIMEOUT_MS = 8_000;
const MAX_AXE_STDOUT_BUFFER_BYTES = 8 * 1024 * 1024;

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves an optional user-installed external `axe` binary ONLY when explicitly opted in
 * via `axeBin` option or `NOUS_IOS_AXE_BIN` environment variable.
 *
 * License boundary: Nous NEVER bundles, embeds, or links GPL-3.0 code. MIT `simctl`/`idb`
 * remains the default whenever `NOUS_IOS_AXE_BIN` / `axeBin` is unset.
 */
export function resolveExternalAxeBinary(opts: {
  axeBin?: string | null;
  env?: NodeJS.ProcessEnv;
  findOnPath?: (name: string) => string | null;
  fileExists?: (path: string) => boolean;
} = {}): string | null {
  const findBin = opts.findOnPath ?? findExecutableOnPath;
  const checkFile = opts.fileExists ?? isExistingFile;

  const raw =
    opts.axeBin !== undefined
      ? opts.axeBin
      : (opts.env ?? process.env).NOUS_IOS_AXE_BIN ?? null;

  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0" || trimmed.toLowerCase() === "false") {
    return null;
  }
  if (trimmed === "1" || trimmed.toLowerCase() === "true" || trimmed === "axe") {
    return findBin("axe");
  }
  if (checkFile(trimmed)) {
    return trimmed;
  }
  // Allow bare command name on PATH if explicitly requested
  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    return findBin(trimmed);
  }
  return null;
}

export interface AxeServeClientOptions {
  udid: string;
  /** Explicit external `axe` binary path (or resolved from `NOUS_IOS_AXE_BIN`). */
  axeBin?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  idleTtlMs?: number;
  defaultTimeoutMs?: number;
  findOnPath?: (name: string) => string | null;
  fileExists?: (path: string) => boolean;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  killTree?: (pid: number, graceMs?: number) => Promise<void>;
}

interface PendingAxeRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Optional external stdio JSON-lines persistent broker client for `axe serve --udid <udid>`.
 * Invokes a user-installed external `axe` binary strictly as a subprocess only when opted in,
 * auto-reaping on idle TTL and cleaning up via Windows `EBUSY`-safe `killProcessTree` + `"close"`.
 */
export class AxeServeClient {
  public readonly udid: string;
  private readonly axeBin: string | null;
  private readonly platform: NodeJS.Platform;
  private readonly idleTtlMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly spawnProcess: NonNullable<AxeServeClientOptions["spawnProcess"]>;
  private readonly killTree: (pid: number, graceMs?: number) => Promise<void>;

  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private nextRequestId = 1;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<number, PendingAxeRequest>();
  private closing: Promise<void> | null = null;

  constructor(opts: AxeServeClientOptions) {
    const cleanUdid = opts.udid.trim();
    if (!cleanUdid || /[\0\r\n]/.test(cleanUdid)) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid iOS simulator UDID "${opts.udid}"`);
    }
    this.udid = cleanUdid;
    this.platform = opts.platform ?? process.platform;
    this.axeBin = resolveExternalAxeBinary({
      axeBin: opts.axeBin,
      env: opts.env,
      findOnPath: opts.findOnPath,
      fileExists: opts.fileExists,
    });
    this.idleTtlMs = Math.max(50, opts.idleTtlMs ?? DEFAULT_AXE_IDLE_TTL_MS);
    this.defaultTimeoutMs = Math.max(200, opts.defaultTimeoutMs ?? DEFAULT_AXE_REQUEST_TIMEOUT_MS);
    this.spawnProcess =
      opts.spawnProcess ??
      ((command, args, env) =>
        spawn(command, [...args], {
          shell: false,
          detached: this.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          env,
        }));
    this.killTree = opts.killTree ?? killProcessTree;
  }

  public isAvailable(): boolean {
    return Boolean(this.axeBin);
  }

  public isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  public getBinaryPath(): string | null {
    return this.axeBin;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.close();
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of [...this.pending.entries()]) {
      this.pending.delete(id);
      req.cleanup();
      req.reject(err);
    }
  }

  private handleStdoutData(chunk: Buffer): void {
    this.stdoutBuf += chunk.toString("utf8");
    if (this.stdoutBuf.length > MAX_AXE_STDOUT_BUFFER_BYTES) {
      this.stdoutBuf = "";
      void this.close();
      return;
    }
    let nlIdx = this.stdoutBuf.indexOf("\n");
    while (nlIdx >= 0) {
      const line = this.stdoutBuf.slice(0, nlIdx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
      if (line.length > 0) {
        this.handleResponseLine(line);
      }
      nlIdx = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleResponseLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    const id = Number(parsed.id);
    if (!Number.isInteger(id)) return;
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    req.cleanup();

    if (parsed.ok === false || parsed.error !== undefined) {
      const errObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof parsed.error === "string"
            ? parsed.error
            : "External axe serve request failed";
      req.reject(new MobileCuaError("DRIVER_UNAVAILABLE", msg));
      return;
    }
    req.resolve(parsed.result ?? parsed.value ?? null);
  }

  private ensureStarted(): ChildProcess {
    if (!this.axeBin) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "External axe binary is not configured or unavailable",
      );
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child;
    }

    const env = buildSanitizedMobileDriverEnv(process.env, { platform: this.platform });
    const child = this.spawnProcess(this.axeBin, ["serve", "--udid", this.udid], env);
    this.child = child;
    this.stdoutBuf = "";

    child.stderr?.resume();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.handleStdoutData(chunk);
    });
    child.once("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.rejectAllPending(
        new MobileCuaError("DRIVER_UNAVAILABLE", `Failed to run external axe serve: ${err.message}`),
      );
    });
    child.once("close", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      this.rejectAllPending(
        new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `External axe serve exited unexpectedly (code=${code ?? "null"})`,
        ),
      );
    });

    return child;
  }

  public async request(
    method: string,
    params: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (opts?.signal?.aborted) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `axe ${method} aborted`);
    }
    if (this.closing) {
      await this.closing;
    }

    const child = this.ensureStarted();
    this.resetIdleTimer();

    const id = this.nextRequestId++;
    const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.defaultTimeoutMs);
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        rejectReq(new MobileCuaError("DRIVER_UNAVAILABLE", `axe ${method} aborted`));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        rejectReq(
          new MobileCuaError("DRIVER_UNAVAILABLE", `axe ${method} timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, cleanup });
      opts?.signal?.addEventListener("abort", onAbort, { once: true });

      if (!child.stdin || child.stdin.destroyed) {
        if (this.pending.delete(id)) {
          cleanup();
          rejectReq(new MobileCuaError("DRIVER_UNAVAILABLE", "External axe stdin is closed"));
        }
        return;
      }

      child.stdin.write(payload, "utf8", (err) => {
        if (err && this.pending.delete(id)) {
          cleanup();
          rejectReq(
            new MobileCuaError("DRIVER_UNAVAILABLE", `Failed writing to axe stdin: ${err.message}`),
          );
        }
      });
    });
  }

  public async tap(
    x: number,
    y: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request(
      "tap",
      {
        x: Math.max(0, Math.round(x)),
        y: Math.max(0, Math.round(y)),
        ...(opts?.durationSec !== undefined ? { duration: opts.durationSec } : {}),
      },
      opts,
    );
  }

  public async doubleTap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request(
      "double_tap",
      { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) },
      opts,
    );
  }

  public async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request(
      "swipe",
      {
        startX: Math.max(0, Math.round(x1)),
        startY: Math.max(0, Math.round(y1)),
        endX: Math.max(0, Math.round(x2)),
        endY: Math.max(0, Math.round(y2)),
        ...(opts?.durationSec !== undefined ? { duration: opts.durationSec } : {}),
      },
      opts,
    );
  }

  public async typeText(
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request("type", { text }, opts);
  }

  public async pressButton(
    button: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request("button", { button }, opts);
  }

  public async pressKey(
    keycode: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request("key", { keycode }, opts);
  }

  public async keyCombo(
    modifiers: readonly number[],
    keycode: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.request("key_combo", { modifiers: [...modifiers], keycode }, opts);
  }

  public async describeAll(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
    return this.request("describe_ui", {}, opts);
  }

  /**
   * Stops the external `axe serve` process cleanly (Windows `EBUSY`-safe).
   */
  public async close(): Promise<void> {
    if (this.closing) {
      await this.closing;
      return;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.stdoutBuf = "";
    this.rejectAllPending(
      new MobileCuaError("DRIVER_UNAVAILABLE", "External axe serve client closed"),
    );
    if (!child) return;

    this.closing = terminateChildProcessSafely(child, {
      killTree: this.killTree,
    }).finally(() => {
      this.closing = null;
    });
    await this.closing;
  }

  public async dispose(): Promise<void> {
    await this.close();
  }
}
