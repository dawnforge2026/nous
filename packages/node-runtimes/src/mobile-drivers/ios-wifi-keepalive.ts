import { spawn, type ChildProcess } from "node:child_process";
import { MobileCuaError } from "../mobile-cua-error.js";
import { findExecutableOnPath, killProcessTree } from "../platform/process-tree.js";
import { buildSanitizedMobileDriverEnv, terminateChildProcessSafely } from "./shared.js";

export const DEFAULT_IOS_WIFI_KEEPALIVE_IDLE_TTL_MS = 60_000;

const SAFE_IOS_UDID_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeIosUdid(udid: string): string {
  const trimmed = udid.trim();
  if (!trimmed || !SAFE_IOS_UDID_RE.test(trimmed)) {
    throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid iOS device UDID "${udid}"`);
  }
  return trimmed;
}

export interface IosCoreDeviceKeepAliveOptions {
  platform?: NodeJS.Platform;
  xcrunBin?: string | null;
  /** Idle TTL (ms) before evicting an active Wi-Fi keep-alive observer (default 60_000 ms). */
  idleTtlMs?: number;
  /** Injectable process spawner for deterministic unit tests. */
  spawnProcess?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  /** Injectable process-tree killer for deterministic unit tests. */
  killTree?: (pid: number, graceMs?: number) => Promise<void>;
  /** Optional clock override. */
  now?: () => number;
}

interface ActiveKeepAliveEntry {
  udid: string;
  child: ChildProcess;
  startedAt: number;
  lastTouchedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

/**
 * Manages background `xcrun devicectl device notification observe --device <udid>` processes
 * to keep macOS CoreDevice Wi-Fi tunnels alive past macOS's ~10s inactivity timeout.
 *
 * Enforces strict per-UDID deduplication, idle TTL eviction, and Windows `EBUSY`-safe
 * `killProcessTree` + `"close"` teardown.
 */
export class IosCoreDeviceKeepAlive {
  private readonly platform: NodeJS.Platform;
  private readonly xcrunBin: string | null;
  private readonly idleTtlMs: number;
  private readonly spawnProcess: NonNullable<IosCoreDeviceKeepAliveOptions["spawnProcess"]>;
  private readonly killTree: (pid: number, graceMs?: number) => Promise<void>;
  private readonly now: () => number;
  private readonly active = new Map<string, ActiveKeepAliveEntry>();
  private readonly stopping = new Map<string, Promise<void>>();

  constructor(opts: IosCoreDeviceKeepAliveOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.xcrunBin =
      opts.xcrunBin !== undefined
        ? opts.xcrunBin
        : this.platform === "darwin"
          ? findExecutableOnPath("xcrun")
          : null;
    this.idleTtlMs = Math.max(50, opts.idleTtlMs ?? DEFAULT_IOS_WIFI_KEEPALIVE_IDLE_TTL_MS);
    this.spawnProcess =
      opts.spawnProcess ??
      ((command, args, env) =>
        spawn(command, [...args], {
          shell: false,
          detached: this.platform !== "win32",
          stdio: ["ignore", "ignore", "pipe"],
          env,
        }));
    this.killTree = opts.killTree ?? killProcessTree;
    this.now = opts.now ?? (() => Date.now());
  }

  public isAvailable(): boolean {
    return this.platform === "darwin" && Boolean(this.xcrunBin);
  }

  public isActive(udid: string): boolean {
    return this.active.has(udid.trim().toLowerCase());
  }

  public activeDeviceIds(): string[] {
    return [...this.active.values()].map((e) => e.udid);
  }

  private armIdleTimer(key: string, entry: ActiveKeepAliveEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.idleTimer = setTimeout(() => {
      if (this.active.get(key) === entry) {
        void this.stop(entry.udid);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  /**
   * Ensures a single keep-alive observer is running for `udid` (deduplicated per UDID)
   * and refreshes its idle eviction timer. Returns `true` when active, `false` when unavailable.
   */
  public touch(udid: string, opts?: { signal?: AbortSignal }): boolean {
    if (!this.isAvailable() || !this.xcrunBin) return false;
    if (opts?.signal?.aborted) return false;

    const cleanUdid = assertSafeIosUdid(udid);
    const key = cleanUdid.toLowerCase();
    const existing = this.active.get(key);
    if (existing) {
      existing.lastTouchedAt = this.now();
      this.armIdleTimer(key, existing);
      return true;
    }

    const env = buildSanitizedMobileDriverEnv(process.env, { platform: this.platform });
    const args = ["devicectl", "device", "notification", "observe", "--device", cleanUdid];
    const child = this.spawnProcess(this.xcrunBin, args, env);

    // Drain stderr so child never stalls on a full pipe buffer
    child.stderr?.resume();

    const nowMs = this.now();
    const entry: ActiveKeepAliveEntry = {
      udid: cleanUdid,
      child,
      startedAt: nowMs,
      lastTouchedAt: nowMs,
      idleTimer: null,
    };
    this.active.set(key, entry);
    this.armIdleTimer(key, entry);

    const cleanupOnExit = () => {
      const current = this.active.get(key);
      if (current === entry) {
        if (current.idleTimer) clearTimeout(current.idleTimer);
        this.active.delete(key);
      }
    };
    child.once("close", cleanupOnExit);
    child.once("error", cleanupOnExit);

    if (opts?.signal) {
      const onAbort = () => {
        void this.stop(cleanUdid);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
      child.once("close", () => {
        opts.signal?.removeEventListener("abort", onAbort);
      });
    }

    return true;
  }

  /**
   * Stops the keep-alive observer for a specific UDID and awaits clean process-tree teardown.
   */
  public async stop(udid: string): Promise<void> {
    const key = udid.trim().toLowerCase();
    const inflightStop = this.stopping.get(key);
    if (inflightStop) {
      await inflightStop;
      return;
    }
    const entry = this.active.get(key);
    if (!entry) return;

    this.active.delete(key);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    const stopPromise = terminateChildProcessSafely(entry.child, {
      killTree: this.killTree,
    }).finally(() => {
      this.stopping.delete(key);
    });
    this.stopping.set(key, stopPromise);
    await stopPromise;
  }

  /**
   * Stops all active CoreDevice Wi-Fi keep-alive observers cleanly.
   */
  public async dispose(): Promise<void> {
    const udids = [...this.active.values()].map((e) => e.udid);
    await Promise.all([
      ...udids.map((id) => this.stop(id)),
      ...this.stopping.values(),
    ]);
  }
}

export type IosLoopbackForwarderKind = "iproxy" | "go-ios" | "devicectl" | "none";

export interface DetectedIosLoopbackForwarder {
  kind: IosLoopbackForwarderKind;
  binaryPath: string | null;
}

export interface IosLoopbackForwardHandle {
  kind: "iproxy" | "go-ios";
  udid: string;
  localPort: number;
  devicePort: number;
  pid?: number;
  stop: () => Promise<void>;
}

/**
 * Auto-detects available host loopback tunnel tools for iOS physical devices:
 * - USB transport prefers `iproxy` (libimobiledevice), falling back to `ios` (`go-ios`).
 * - Wireless transport prefers `ios` (`go-ios`), falling back to `xcrun devicectl`.
 */
export function detectIosLoopbackForwarder(opts: {
  transport?: "usb" | "wireless";
  platform?: NodeJS.Platform;
  iproxyBin?: string | null;
  goIosBin?: string | null;
  xcrunBin?: string | null;
  findOnPath?: (name: string) => string | null;
} = {}): DetectedIosLoopbackForwarder {
  const platform = opts.platform ?? process.platform;
  const findBin = opts.findOnPath ?? findExecutableOnPath;
  const iproxy = opts.iproxyBin !== undefined ? opts.iproxyBin : findBin("iproxy");
  const goIos = opts.goIosBin !== undefined ? opts.goIosBin : findBin("ios");
  const xcrun =
    opts.xcrunBin !== undefined
      ? opts.xcrunBin
      : platform === "darwin"
        ? findBin("xcrun")
        : null;

  if (opts.transport === "wireless") {
    if (goIos) return { kind: "go-ios", binaryPath: goIos };
    if (xcrun) return { kind: "devicectl", binaryPath: xcrun };
    if (iproxy) return { kind: "iproxy", binaryPath: iproxy };
    return { kind: "none", binaryPath: null };
  }

  if (iproxy) return { kind: "iproxy", binaryPath: iproxy };
  if (goIos) return { kind: "go-ios", binaryPath: goIos };
  if (xcrun) return { kind: "devicectl", binaryPath: xcrun };
  return { kind: "none", binaryPath: null };
}

/**
 * Spawns a managed loopback port forwarder (`iproxy` for USB or `go-ios` for USB/Wi-Fi)
 * with clean `killProcessTree` + `"close"` teardown.
 */
export function startIosLoopbackForwarder(opts: {
  udid: string;
  localPort: number;
  devicePort: number;
  transport?: "usb" | "wireless";
  platform?: NodeJS.Platform;
  iproxyBin?: string | null;
  goIosBin?: string | null;
  findOnPath?: (name: string) => string | null;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  killTree?: (pid: number, graceMs?: number) => Promise<void>;
  signal?: AbortSignal;
}): IosLoopbackForwardHandle {
  const udid = assertSafeIosUdid(opts.udid);
  if (!Number.isInteger(opts.localPort) || opts.localPort < 1 || opts.localPort > 65535) {
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid localPort: ${opts.localPort}`);
  }
  if (!Number.isInteger(opts.devicePort) || opts.devicePort < 1 || opts.devicePort > 65535) {
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid devicePort: ${opts.devicePort}`);
  }
  if (opts.signal?.aborted) {
    throw new MobileCuaError("DRIVER_UNAVAILABLE", "iOS loopback forwarder startup aborted");
  }

  const platform = opts.platform ?? process.platform;
  const detected = detectIosLoopbackForwarder({
    transport: opts.transport,
    platform,
    iproxyBin: opts.iproxyBin,
    goIosBin: opts.goIosBin,
    xcrunBin: null,
    findOnPath: opts.findOnPath,
  });

  if ((detected.kind !== "iproxy" && detected.kind !== "go-ios") || !detected.binaryPath) {
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `No iOS loopback port forwarder found (install iproxy or go-ios)`,
    );
  }

  const args =
    detected.kind === "iproxy"
      ? ["-u", udid, `${opts.localPort}:${opts.devicePort}`]
      : ["forward", `--udid=${udid}`, String(opts.localPort), String(opts.devicePort)];

  const env = buildSanitizedMobileDriverEnv(process.env, { platform });
  const spawner =
    opts.spawnProcess ??
    ((command, spawnArgs, spawnEnv) =>
      spawn(command, [...spawnArgs], {
        shell: false,
        detached: platform !== "win32",
        stdio: ["ignore", "ignore", "pipe"],
        env: spawnEnv,
      }));
  const child = spawner(detected.binaryPath, args, env);
  child.stderr?.resume();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = terminateChildProcessSafely(child, {
        killTree: opts.killTree ?? killProcessTree,
      });
    }
    return stopPromise;
  };

  if (opts.signal) {
    const onAbort = () => {
      void stop();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    child.once("close", () => {
      opts.signal?.removeEventListener("abort", onAbort);
    });
  }

  return {
    kind: detected.kind,
    udid,
    localPort: opts.localPort,
    devicePort: opts.devicePort,
    ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
    stop,
  };
}
