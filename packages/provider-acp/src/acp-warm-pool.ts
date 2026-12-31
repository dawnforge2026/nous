import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  deriveSandboxParentProxyFromEnv,
  killProcessTree,
  prepareSandboxedCommand,
  type SandboxSpec,
} from "@nous/node-runtimes";
import {
  resolveLegacyPermissionMode,
  type AcpPermissionPolicy,
  type PermissionLevel,
  type SessionPermissionMode,
} from "@nous/protocol";
import { sanitizeAgentEnv } from "./env-sanitizer.js";

export const DEFAULT_WARM_POOL_MAX_IDLE_PER_PROVIDER = 3;
export const MAX_WARM_POOL_MAX_IDLE_PER_PROVIDER = 6;
export const DEFAULT_WARM_POOL_IDLE_TTL_MS = 10 * 60_000;
export const DEFAULT_WARM_POOL_MAX_CONCURRENT_PREWARMS = 2;
export const DEFAULT_WARM_POOL_INIT_TIMEOUT_MS = 35_000;
export const DEFAULT_WARM_POOL_KILL_GRACE_MS = 500;
export const NEUTRAL_WARM_POOL_CWD_KEY = "neutral";

export interface ResolveRunnableCommandOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
  existsSyncFn?: (path: string) => boolean;
  accessSyncFn?: (path: string, mode?: number) => void;
}

const JS_SCRIPT_EXT_RE = /\.(?:m|c)?js$/i;

/**
 * Defense-in-depth wrapper for configured ACP provider commands pointing to `.js`/`.mjs`/`.cjs`
 * entrypoints:
 * - On Windows (`win32`), `.js` files cannot be spawned directly without an interpreter, so wrap
 *   with `process.execPath` (`node`).
 * - On POSIX, if the target script exists on disk without execute permission (`X_OK` throws
 *   `EACCES`), automatically wrap with `process.execPath` so missing `chmod +x` never breaks turns.
 */
export function resolveRunnableProviderCommand(
  command: string,
  args: readonly string[],
  opts?: ResolveRunnableCommandOptions,
): { command: string; args: string[] } {
  const trimmed = command.trim();
  const clonedArgs = [...args];
  if (!JS_SCRIPT_EXT_RE.test(trimmed)) {
    return { command: trimmed, args: clonedArgs };
  }
  const platform = opts?.platform ?? process.platform;
  const execPath = opts?.execPath ?? process.execPath;
  if (platform === "win32") {
    return { command: execPath, args: [trimmed, ...clonedArgs] };
  }
  const existsFn = opts?.existsSyncFn ?? existsSync;
  const accessFn = opts?.accessSyncFn ?? accessSync;
  const resolvedPath =
    !isAbsolute(trimmed) && opts?.cwd ? resolve(opts.cwd, trimmed) : trimmed;
  if (existsFn(resolvedPath)) {
    try {
      accessFn(resolvedPath, fsConstants.X_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (!code || code === "EACCES" || code === "EPERM") {
        return { command: execPath, args: [trimmed, ...clonedArgs] };
      }
    }
  }
  return { command: trimmed, args: clonedArgs };
}

export interface AcpWarmPoolKey {
  providerId: string;
  cwdHashOrNeutral: string;
  envFingerprint: string;
}

export interface AcpWarmSpawnSpec {
  providerId: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
  sandbox?: SandboxSpec | null;
  initializeTimeoutMs?: number;
}

export interface WarmAcpClientRouter {
  onRequestPermission?: (ctx: {
    params: acp.RequestPermissionRequest;
  }) => Promise<acp.RequestPermissionResponse>;
  onSessionUpdate?: (ctx: { params: acp.SessionNotification }) => Promise<void> | void;
  onAuthStatusUpdate?: (ctx: { params: unknown }) => Promise<void> | void;
  onQuotaStatusUpdate?: (ctx: { params: unknown }) => Promise<void> | void;
  onWildcardNotification?: (ctx: { method: string; params: unknown }) => Promise<void> | void;
}

export interface WarmAcpHandle {
  readonly id: string;
  readonly key: AcpWarmPoolKey;
  readonly cacheKey: string;
  readonly cwd: string;
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly pid?: number;
  readonly childClosed: Promise<void>;
  readonly cleanupSandbox: () => void;
  readonly conn: acp.ClientConnection;
  readonly initResponse: acp.InitializeResponse;
  readonly createdAt: number;
  readonly initializedAt: number;
  readonly expiresAt: number;
  getStderrBuf(): string;
  attachRouter(router: WarmAcpClientRouter | null): void;
  isHealthy(): boolean;
  dispose(): Promise<void>;
}

export interface AcpWarmPoolOptions {
  /** Enable or disable warm process pooling (default: true). When false, acquire() returns null and prewarm() is a no-op. */
  enabled?: boolean;
  /** Max idle pre-initialized handles per providerId (default: 3, capped at 6). */
  maxIdlePerProvider?: number;
  /** Idle TTL in ms before an unused pooled handle is automatically evicted and killed (default: 10 min). */
  idleTtlMs?: number;
  /** Max concurrent background prewarm spawns across all keys (default: 2, clamped 1..8). */
  maxConcurrentPrewarms?: number;
  /** Timeout for ACP `initialize` handshake during prewarm (default: 35s). */
  initializeTimeoutMs?: number;
  /** Grace period (ms) passed to `killProcessTree` before hard-kill (default: 500ms). */
  killGraceMs?: number;
  /** Optional resolver allowing callers to invoke `prewarm(key)` without passing `spec` each time. */
  spawnConfigResolver?: (key: AcpWarmPoolKey) => AcpWarmSpawnSpec | null | undefined;
  /** Optional clock for deterministic testing. */
  now?: () => number;
}

export interface AcpWarmPoolStats {
  enabled: boolean;
  disposed: boolean;
  idleCount: number;
  idleByProvider: Record<string, number>;
  inFlightPrewarms: number;
  hits: number;
  misses: number;
  prewarmSuccesses: number;
  prewarmFailures: number;
  evictions: number;
  unhealthySkips: number;
}

interface InternalWarmHandle extends WarmAcpHandle {
  idleTimer: NodeJS.Timeout | null;
  alive: boolean;
  disposed: boolean;
}

interface InFlightPrewarmRecord {
  promise: Promise<boolean>;
  abortController: AbortController;
}

export function computeCwdHashOrNeutral(cwd?: string | null): string {
  if (!cwd || cwd.trim().length === 0 || cwd.trim() === NEUTRAL_WARM_POOL_CWD_KEY) {
    return NEUTRAL_WARM_POOL_CWD_KEY;
  }
  const normalized = resolve(cwd);
  const canonical =
    process.platform === "win32" || process.platform === "darwin"
      ? normalized.toLowerCase()
      : normalized;
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function computeEnvFingerprint(params: {
  command: string;
  args?: readonly string[];
  env: Record<string, string>;
  sandbox?: SandboxSpec | null;
  permissionLevel?: PermissionLevel;
  permissionMode?: SessionPermissionMode;
  acpPermissionPolicy?: AcpPermissionPolicy;
}): string {
  const hash = createHash("sha256");
  hash.update(`cmd:${params.command}\0`);
  for (const arg of params.args ?? []) {
    hash.update(`arg:${arg}\0`);
  }
  const effectiveMode = resolveLegacyPermissionMode({
    permissionMode: params.permissionMode,
    permissionLevel: params.permissionLevel,
    acpPermissionPolicy: params.acpPermissionPolicy,
  });
  const poolTier =
    effectiveMode === "read_only"
      ? "read_only"
      : effectiveMode === "full_access"
        ? "full_access"
        : "interactive";
  hash.update(`tier:${poolTier}\0`);
  if (params.sandbox) {
    const sandboxSig = JSON.stringify({
      allowWriteDirs: [...params.sandbox.allowWriteDirs].map((d) => resolve(d)).sort(),
      allowReadDirs: [...(params.sandbox.allowReadDirs ?? [])].map((d) => resolve(d)).sort(),
      denyReadDirs: [...(params.sandbox.denyReadDirs ?? [])].map((d) => resolve(d)).sort(),
      denyWriteDirs: [...(params.sandbox.denyWriteDirs ?? [])].map((d) => resolve(d)).sort(),
      allowedDomains: [...(params.sandbox.allowedDomains ?? [])].sort(),
      ...(params.sandbox.parentProxy ? { parentProxy: params.sandbox.parentProxy } : {}),
      ...(params.sandbox.allowLocalBinding !== undefined
        ? { allowLocalBinding: params.sandbox.allowLocalBinding }
        : {}),
      ...(params.sandbox.allowLocalPorts?.length
        ? { allowLocalPorts: [...params.sandbox.allowLocalPorts].sort((a, b) => a - b) }
        : {}),
      ...(params.sandbox.allowUnixSockets?.length
        ? { allowUnixSockets: [...params.sandbox.allowUnixSockets].sort() }
        : {}),
      ...(params.sandbox.allowAllUnixSockets !== undefined
        ? { allowAllUnixSockets: params.sandbox.allowAllUnixSockets }
        : {}),
      ...(params.sandbox.allowMachLookup?.length
        ? { allowMachLookup: [...params.sandbox.allowMachLookup].sort() }
        : {}),
    });
    hash.update(`sandbox:${sandboxSig}\0`);
  } else {
    hash.update("sandbox:none\0");
  }
  const sortedKeys = Object.keys(params.env).sort();
  for (const k of sortedKeys) {
    hash.update(`env:${k}=${params.env[k] ?? ""}\0`);
  }
  return hash.digest("hex").slice(0, 16);
}

export function serializeAcpWarmPoolKey(key: AcpWarmPoolKey): string {
  return `${key.providerId.trim()}\0${key.cwdHashOrNeutral.trim()}\0${key.envFingerprint.trim()}`;
}

function isPidStillAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but we lack permission to signal it; ESRCH means it is gone.
    return code === "EPERM";
  }
}

/**
 * Generic, cross-platform Warm ACP Process Pool managing pre-spawned, already-`initialize`d
 * ACP child process transports keyed by `(providerId, cwdHashOrNeutral, envFingerprint)`.
 *
 * Guarantees:
 * - Bounded per-provider idle capacity (`maxIdlePerProvider`, default `3`, cap `6`).
 * - Automatic idle eviction after `idleTtlMs` (default 10 min) with unref'd timers.
 * - Single-flight deduplication and bounded concurrency for background `prewarm()`.
 * - Zero secret leakage into child env via `sanitizeAgentEnv`.
 * - Clean `killProcessTree` + `"close"` event wait on eviction, `drain()`, and `dispose()`
 *   (strictly honoring the Windows `EBUSY` directory handle release invariant).
 */
export class AcpWarmPool {
  public readonly isEnabled: boolean;
  public readonly maxIdlePerProvider: number;
  public readonly idleTtlMs: number;
  public readonly maxConcurrentPrewarms: number;
  private readonly initializeTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly spawnConfigResolver?: (key: AcpWarmPoolKey) => AcpWarmSpawnSpec | null | undefined;
  private readonly now: () => number;

  private disposed = false;
  private readonly idleByKey = new Map<string, InternalWarmHandle[]>();
  private readonly inFlightPrewarms = new Map<string, InFlightPrewarmRecord>();
  private readonly pendingDisposals = new Set<Promise<void>>();
  private activePrewarmSlots = 0;
  private readonly prewarmWaiters: Array<() => void> = [];

  private hits = 0;
  private misses = 0;
  private prewarmSuccesses = 0;
  private prewarmFailures = 0;
  private evictions = 0;
  private unhealthySkips = 0;

  constructor(opts: AcpWarmPoolOptions = {}) {
    this.isEnabled = opts.enabled ?? true;
    const rawMaxIdle = opts.maxIdlePerProvider;
    this.maxIdlePerProvider =
      typeof rawMaxIdle === "number" && Number.isFinite(rawMaxIdle)
        ? Math.max(0, Math.min(MAX_WARM_POOL_MAX_IDLE_PER_PROVIDER, Math.trunc(rawMaxIdle)))
        : DEFAULT_WARM_POOL_MAX_IDLE_PER_PROVIDER;
    const rawIdleTtl = opts.idleTtlMs;
    this.idleTtlMs =
      typeof rawIdleTtl === "number" && Number.isFinite(rawIdleTtl) && rawIdleTtl > 0
        ? Math.trunc(rawIdleTtl)
        : DEFAULT_WARM_POOL_IDLE_TTL_MS;
    const rawMaxConcurrent = opts.maxConcurrentPrewarms;
    this.maxConcurrentPrewarms =
      typeof rawMaxConcurrent === "number" && Number.isFinite(rawMaxConcurrent)
        ? Math.max(1, Math.min(8, Math.trunc(rawMaxConcurrent)))
        : DEFAULT_WARM_POOL_MAX_CONCURRENT_PREWARMS;
    const rawInitTimeout = opts.initializeTimeoutMs;
    this.initializeTimeoutMs =
      typeof rawInitTimeout === "number" && Number.isFinite(rawInitTimeout) && rawInitTimeout > 0
        ? Math.trunc(rawInitTimeout)
        : DEFAULT_WARM_POOL_INIT_TIMEOUT_MS;
    const rawKillGrace = opts.killGraceMs;
    this.killGraceMs =
      typeof rawKillGrace === "number" && Number.isFinite(rawKillGrace) && rawKillGrace >= 0
        ? Math.trunc(rawKillGrace)
        : DEFAULT_WARM_POOL_KILL_GRACE_MS;
    this.spawnConfigResolver = opts.spawnConfigResolver;
    this.now = opts.now ?? (() => Date.now());
  }

  public getStats(): AcpWarmPoolStats {
    const idleByProvider: Record<string, number> = {};
    let idleCount = 0;
    for (const bucket of this.idleByKey.values()) {
      for (const h of bucket) {
        idleCount += 1;
        idleByProvider[h.key.providerId] = (idleByProvider[h.key.providerId] ?? 0) + 1;
      }
    }
    return {
      enabled: this.isEnabled,
      disposed: this.disposed,
      idleCount,
      idleByProvider,
      inFlightPrewarms: this.inFlightPrewarms.size,
      hits: this.hits,
      misses: this.misses,
      prewarmSuccesses: this.prewarmSuccesses,
      prewarmFailures: this.prewarmFailures,
      evictions: this.evictions,
      unhealthySkips: this.unhealthySkips,
    };
  }

  public isHandleHealthy(handle: WarmAcpHandle): boolean {
    const internal = handle as InternalWarmHandle;
    if (internal.disposed || !internal.alive) return false;
    if (this.now() >= internal.expiresAt) return false;
    const { child, conn } = internal;
    if (child.exitCode !== null || child.signalCode !== null || child.killed) return false;
    if (conn.signal.aborted) return false;
    if (
      !child.stdin ||
      child.stdin.destroyed ||
      !child.stdin.writable ||
      child.stdin.writableEnded
    ) {
      return false;
    }
    if (!child.stdout || child.stdout.destroyed || child.stdout.readableEnded) {
      return false;
    }
    if (child.pid !== undefined && !isPidStillAlive(child.pid)) {
      return false;
    }
    return true;
  }

  /**
   * Immediately acquires an already-`initialize`d healthy handle for `key` (returns in < 50ms,
   * typically < 1ms). Skips and disposes any dead/crashed/expired handles gracefully.
   * Returns `null` when no healthy warm handle is ready so callers seamlessly fall back to cold spawn.
   */
  public acquire(key: AcpWarmPoolKey): WarmAcpHandle | null {
    if (!this.isEnabled || this.disposed) {
      this.misses += 1;
      return null;
    }
    const cacheKey = serializeAcpWarmPoolKey(key);
    const bucket = this.idleByKey.get(cacheKey);
    if (!bucket || bucket.length === 0) {
      this.misses += 1;
      return null;
    }

    while (bucket.length > 0) {
      // Pop freshest handle (LIFO) for maximum remaining TTL
      const candidate = bucket.pop()!;
      if (candidate.idleTimer) {
        clearTimeout(candidate.idleTimer);
        candidate.idleTimer = null;
      }
      if (this.isHandleHealthy(candidate)) {
        if (bucket.length === 0) {
          this.idleByKey.delete(cacheKey);
        }
        this.hits += 1;
        return candidate;
      }
      this.unhealthySkips += 1;
      this.trackBackgroundDisposal(candidate.dispose());
    }

    this.idleByKey.delete(cacheKey);
    this.misses += 1;
    return null;
  }

  /**
   * Asynchronously spawns and runs the ACP `initialize` handshake in the background without
   * blocking callers. Deduplicates concurrent `prewarm()` calls for the same key and enforces
   * bounded concurrency (`maxConcurrentPrewarms`) and per-provider idle capacity (`maxIdlePerProvider`).
   */
  public prewarm(
    key: AcpWarmPoolKey,
    spec?: AcpWarmSpawnSpec,
    opts?: { allowAdditional?: boolean; signal?: AbortSignal },
  ): Promise<boolean> {
    if (!this.isEnabled || this.disposed || this.maxIdlePerProvider <= 0) {
      return Promise.resolve(false);
    }
    if (opts?.signal?.aborted) {
      return Promise.resolve(false);
    }

    const cacheKey = serializeAcpWarmPoolKey(key);
    const existingInFlight = this.inFlightPrewarms.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight.promise;
    }

    const existingHealthy = this.countHealthyIdleForKey(cacheKey);
    if (existingHealthy >= 1 && !opts?.allowAdditional) {
      return Promise.resolve(true);
    }
    if (existingHealthy >= this.maxIdlePerProvider) {
      return Promise.resolve(true);
    }

    const resolvedSpec = spec ?? this.spawnConfigResolver?.(key);
    if (!resolvedSpec) {
      return Promise.resolve(false);
    }

    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort();
    if (opts?.signal) {
      opts.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const promise = this.runPrewarmSingleFlight(
      key,
      cacheKey,
      resolvedSpec,
      abortController.signal,
    ).finally(() => {
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onExternalAbort);
      }
      if (this.inFlightPrewarms.get(cacheKey)?.promise === promise) {
        this.inFlightPrewarms.delete(cacheKey);
      }
    });

    this.inFlightPrewarms.set(cacheKey, { promise, abortController });
    return promise;
  }

  /**
   * Evicts and cleanly terminates all idle pooled handles and aborts in-flight prewarms
   * belonging to `providerId` (critical before/after `node.cli_update` so Windows avoids `EBUSY`
   * file locks and upgraded CLI binaries take effect immediately).
   */
  public async evictForProvider(providerId: string): Promise<number> {
    const target = providerId.trim().toLowerCase();
    if (!target) return 0;

    const matchingPrewarms: Promise<boolean>[] = [];
    for (const [cacheKey, rec] of this.inFlightPrewarms.entries()) {
      const keyProvider = cacheKey.split("|", 1)[0]?.trim().toLowerCase() ?? "";
      if (keyProvider === target) {
        rec.abortController.abort();
        matchingPrewarms.push(rec.promise);
      }
    }

    const victims: InternalWarmHandle[] = [];
    for (const [cacheKey, bucket] of this.idleByKey.entries()) {
      const kept: InternalWarmHandle[] = [];
      for (const handle of bucket) {
        if (handle.key.providerId.trim().toLowerCase() === target) {
          if (handle.idleTimer) {
            clearTimeout(handle.idleTimer);
            handle.idleTimer = null;
          }
          victims.push(handle);
        } else {
          kept.push(handle);
        }
      }
      if (kept.length === 0) {
        this.idleByKey.delete(cacheKey);
      } else {
        this.idleByKey.set(cacheKey, kept);
      }
    }

    this.evictions += victims.length;
    await Promise.allSettled([
      ...matchingPrewarms,
      ...victims.map((h) => h.dispose()),
    ]);
    return victims.length;
  }

  /**
   * Evicts and cleanly terminates all idle pooled handles whose working directory lies inside
   * `targetPath` (critical on Windows before `git worktree remove` to avoid `EBUSY`).
   */
  public async evictForPath(targetPath: string): Promise<number> {
    const normTarget = resolve(targetPath);
    const victims: InternalWarmHandle[] = [];

    for (const [cacheKey, bucket] of this.idleByKey.entries()) {
      const kept: InternalWarmHandle[] = [];
      for (const handle of bucket) {
        const rel = relative(normTarget, handle.cwd);
        const isInside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
        if (isInside) {
          if (handle.idleTimer) {
            clearTimeout(handle.idleTimer);
            handle.idleTimer = null;
          }
          victims.push(handle);
        } else {
          kept.push(handle);
        }
      }
      if (kept.length === 0) {
        this.idleByKey.delete(cacheKey);
      } else {
        this.idleByKey.set(cacheKey, kept);
      }
    }

    this.evictions += victims.length;
    await Promise.allSettled(victims.map((h) => h.dispose()));
    return victims.length;
  }

  /**
   * Drains all in-flight prewarms and idle handles, killing every child process tree cleanly
   * via `killProcessTree` and awaiting `"close"` before returning. Pool remains usable unless
   * `dispose()` was called.
   */
  public async drain(): Promise<void> {
    const inFlight = [...this.inFlightPrewarms.values()];
    for (const rec of inFlight) {
      rec.abortController.abort();
    }
    // Wake any queued prewarm waiters so they exit cleanly on abort
    while (this.prewarmWaiters.length > 0) {
      const wake = this.prewarmWaiters.shift();
      wake?.();
    }

    const idleHandles: InternalWarmHandle[] = [];
    for (const bucket of this.idleByKey.values()) {
      for (const h of bucket) {
        if (h.idleTimer) {
          clearTimeout(h.idleTimer);
          h.idleTimer = null;
        }
        idleHandles.push(h);
      }
    }
    this.idleByKey.clear();

    await Promise.allSettled([
      ...inFlight.map((rec) => rec.promise),
      ...idleHandles.map((h) => h.dispose()),
      ...[...this.pendingDisposals],
    ]);
  }

  /**
   * Permanently disposes the pool: marks it disposed, aborts in-flight prewarms, kills all idle
   * process trees via `killProcessTree`, and awaits every child `"close"` event (Windows `EBUSY`-safe).
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.drain();
  }

  private trackBackgroundDisposal(p: Promise<void>): void {
    const tracked = p.catch(() => undefined).finally(() => {
      this.pendingDisposals.delete(tracked);
    });
    this.pendingDisposals.add(tracked);
  }

  private countHealthyIdleForKey(cacheKey: string): number {
    const bucket = this.idleByKey.get(cacheKey);
    if (!bucket || bucket.length === 0) return 0;
    const kept: InternalWarmHandle[] = [];
    for (const h of bucket) {
      if (this.isHandleHealthy(h)) {
        kept.push(h);
      } else {
        if (h.idleTimer) {
          clearTimeout(h.idleTimer);
          h.idleTimer = null;
        }
        this.unhealthySkips += 1;
        this.trackBackgroundDisposal(h.dispose());
      }
    }
    if (kept.length === 0) {
      this.idleByKey.delete(cacheKey);
    } else {
      this.idleByKey.set(cacheKey, kept);
    }
    return kept.length;
  }

  private countIdleForProvider(providerId: string): number {
    let count = 0;
    for (const bucket of this.idleByKey.values()) {
      for (const h of bucket) {
        if (h.key.providerId === providerId) {
          count += 1;
        }
      }
    }
    return count;
  }

  private evictOldestForProvider(providerId: string): void {
    let oldestKey: string | null = null;
    let oldestIdx = -1;
    let oldestTime = Infinity;

    for (const [cacheKey, bucket] of this.idleByKey.entries()) {
      for (let i = 0; i < bucket.length; i++) {
        const h = bucket[i]!;
        if (h.key.providerId === providerId && h.initializedAt < oldestTime) {
          oldestTime = h.initializedAt;
          oldestKey = cacheKey;
          oldestIdx = i;
        }
      }
    }

    if (oldestKey !== null && oldestIdx >= 0) {
      const bucket = this.idleByKey.get(oldestKey);
      if (bucket) {
        const [victim] = bucket.splice(oldestIdx, 1);
        if (bucket.length === 0) {
          this.idleByKey.delete(oldestKey);
        }
        if (victim) {
          if (victim.idleTimer) {
            clearTimeout(victim.idleTimer);
            victim.idleTimer = null;
          }
          this.evictions += 1;
          this.trackBackgroundDisposal(victim.dispose());
        }
      }
    }
  }

  private evictHandleById(cacheKey: string, handleId: string): void {
    const bucket = this.idleByKey.get(cacheKey);
    if (!bucket) return;
    const idx = bucket.findIndex((h) => h.id === handleId);
    if (idx < 0) return;
    const [victim] = bucket.splice(idx, 1);
    if (bucket.length === 0) {
      this.idleByKey.delete(cacheKey);
    }
    if (victim) {
      if (victim.idleTimer) {
        clearTimeout(victim.idleTimer);
        victim.idleTimer = null;
      }
      this.evictions += 1;
      this.trackBackgroundDisposal(victim.dispose());
    }
  }

  private removeDeadHandle(cacheKey: string, handleId: string): void {
    const bucket = this.idleByKey.get(cacheKey);
    if (!bucket) return;
    const idx = bucket.findIndex((h) => h.id === handleId);
    if (idx < 0) return;
    const [dead] = bucket.splice(idx, 1);
    if (bucket.length === 0) {
      this.idleByKey.delete(cacheKey);
    }
    if (dead?.idleTimer) {
      clearTimeout(dead.idleTimer);
      dead.idleTimer = null;
    }
  }

  private async acquirePrewarmSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.disposed) return false;
    if (this.activePrewarmSlots < this.maxConcurrentPrewarms) {
      this.activePrewarmSlots += 1;
      return true;
    }
    return await new Promise<boolean>((resolveSlot) => {
      let settled = false;
      const onWake = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted || this.disposed) {
          resolveSlot(false);
          return;
        }
        this.activePrewarmSlots += 1;
        resolveSlot(true);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = this.prewarmWaiters.indexOf(onWake);
        if (idx >= 0) this.prewarmWaiters.splice(idx, 1);
        resolveSlot(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.prewarmWaiters.push(onWake);
    });
  }

  private releasePrewarmSlot(): void {
    this.activePrewarmSlots = Math.max(0, this.activePrewarmSlots - 1);
    while (this.prewarmWaiters.length > 0 && this.activePrewarmSlots < this.maxConcurrentPrewarms) {
      const next = this.prewarmWaiters.shift();
      next?.();
    }
  }

  private async runPrewarmSingleFlight(
    key: AcpWarmPoolKey,
    cacheKey: string,
    spec: AcpWarmSpawnSpec,
    signal: AbortSignal,
  ): Promise<boolean> {
    const acquiredSlot = await this.acquirePrewarmSlot(signal);
    if (!acquiredSlot) return false;

    try {
      if (this.disposed || signal.aborted) return false;
      const handle = await this.spawnAndInitializeHandle(key, cacheKey, spec, signal);
      if (this.disposed || signal.aborted || !this.isHandleHealthy(handle)) {
        await handle.dispose();
        return false;
      }

      // Enforce per-provider maxIdlePerProvider cap before inserting
      while (this.countIdleForProvider(key.providerId) >= this.maxIdlePerProvider) {
        this.evictOldestForProvider(key.providerId);
      }

      let bucket = this.idleByKey.get(cacheKey);
      if (!bucket) {
        bucket = [];
        this.idleByKey.set(cacheKey, bucket);
      }
      bucket.push(handle);

      const ttlDelay = Math.max(1, handle.expiresAt - this.now());
      handle.idleTimer = setTimeout(() => {
        this.evictHandleById(cacheKey, handle.id);
      }, ttlDelay);
      handle.idleTimer.unref?.();

      this.prewarmSuccesses += 1;
      return true;
    } catch {
      this.prewarmFailures += 1;
      return false;
    } finally {
      this.releasePrewarmSlot();
    }
  }

  private async spawnAndInitializeHandle(
    key: AcpWarmPoolKey,
    cacheKey: string,
    spec: AcpWarmSpawnSpec,
    signal: AbortSignal,
  ): Promise<InternalWarmHandle> {
    const resolvedCwd = resolve(spec.cwd);
    const createdAt = this.now();
    const spawnArgs = [...(spec.args ?? [])];

    // Zero secrets leaked into child env — strictly sanitized via sanitizeAgentEnv
    const cleanEnv = sanitizeAgentEnv(spec.baseEnv ?? process.env, {
      allowlistKeys: spec.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...spec.extraEnv },
    });

    const runnable = resolveRunnableProviderCommand(spec.command, spawnArgs, {
      cwd: resolvedCwd,
    });
    const derivedParentProxy =
      spec.sandbox && !spec.sandbox.parentProxy
        ? deriveSandboxParentProxyFromEnv(cleanEnv)
        : undefined;
    const prepared = spec.sandbox
      ? prepareSandboxedCommand(runnable.command, runnable.args, {
          ...spec.sandbox,
          cwd: spec.sandbox.cwd ?? resolvedCwd,
          ...(derivedParentProxy ? { parentProxy: derivedParentProxy } : {}),
        })
      : {
          executable: runnable.command,
          args: runnable.args,
          cleanup: () => undefined,
          sandboxed: false,
        };

    let sandboxCleaned = false;
    const cleanupSandboxOnce = () => {
      if (sandboxCleaned) return;
      sandboxCleaned = true;
      prepared.cleanup();
    };

    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawn(prepared.executable, prepared.args, {
        cwd: resolvedCwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      });
    } catch (err) {
      cleanupSandboxOnce();
      throw err;
    }

    let spawnError: Error | null = null;
    let rejectOnSpawnError: ((err: Error) => void) | undefined;
    const spawnErrorPromise = new Promise<never>((_, reject) => {
      rejectOnSpawnError = reject;
    });
    spawnErrorPromise.catch(() => undefined);

    let resolveChildClosed!: () => void;
    const childClosed = new Promise<void>((resolveClosed) => {
      resolveChildClosed = resolveClosed;
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveClosed();
      } else {
        child.once("close", () => resolveClosed());
      }
    });

    const handleId = `warm_${randomUUID().slice(0, 12)}`;
    let stderrBuf = "";
    let router: WarmAcpClientRouter | null = null;
    let disposePromise: Promise<void> | null = null;

    child.on("error", (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      if (!spawnError) spawnError = wrapped;
      resolveChildClosed();
      rejectOnSpawnError?.(wrapped);
    });
    child.stdin.on("error", () => undefined);
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);
    child.stderr.on("data", (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString("utf-8")).slice(-2000);
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const clientApp = acp
      .client({ name: "nous-node-agent" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        if (router?.onRequestPermission) {
          return await router.onRequestPermission(ctx);
        }
        return { outcome: { outcome: "cancelled" as const } };
      })
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        await router?.onSessionUpdate?.(ctx);
      })
      .onNotification(acp.methods.client.auth.statusUpdate, async (ctx) => {
        await router?.onAuthStatusUpdate?.(ctx);
      })
      .onNotification(
        "quota/status_update",
        (raw: unknown) => raw,
        async (ctx) => {
          await router?.onQuotaStatusUpdate?.(ctx);
        },
      )
      .onNotification("*", async (ctx) => {
        await router?.onWildcardNotification?.(ctx);
      });

    const conn = clientApp.connect(stream);

    const disposeInternal = (): Promise<void> => {
      if (disposePromise) return disposePromise;
      handle.disposed = true;
      handle.alive = false;
      router = null;
      if (handle.idleTimer) {
        clearTimeout(handle.idleTimer);
        handle.idleTimer = null;
      }
      disposePromise = (async () => {
        try {
          conn.close();
        } catch {
          // ignore
        }
        try {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          // ignore
        }
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          await killProcessTree(child.pid, this.killGraceMs).catch(() => undefined);
        }
        await Promise.race([
          childClosed,
          new Promise<void>((r) => {
            const t = setTimeout(r, 2_000);
            t.unref?.();
          }),
        ]);
        cleanupSandboxOnce();
      })();
      return disposePromise;
    };

    const handle: InternalWarmHandle = {
      id: handleId,
      key: { ...key },
      cacheKey,
      cwd: resolvedCwd,
      child,
      pid: child.pid,
      childClosed,
      cleanupSandbox: cleanupSandboxOnce,
      conn,
      initResponse: null as unknown as acp.InitializeResponse,
      createdAt,
      initializedAt: createdAt,
      expiresAt: createdAt + this.idleTtlMs,
      idleTimer: null,
      alive: true,
      disposed: false,
      getStderrBuf: () => stderrBuf,
      attachRouter: (nextRouter) => {
        router = nextRouter;
      },
      isHealthy: () => this.isHandleHealthy(handle),
      dispose: disposeInternal,
    };

    child.once("exit", () => {
      handle.alive = false;
      this.removeDeadHandle(cacheKey, handleId);
    });
    void conn.closed.finally(() => {
      handle.alive = false;
      this.removeDeadHandle(cacheKey, handleId);
    });

    if (spawnError || signal.aborted) {
      await handle.dispose();
      throw spawnError ?? new Error(`ACP warm prewarm aborted for ${spec.providerId}`);
    }

    const initTimeoutMs = spec.initializeTimeoutMs ?? this.initializeTimeoutMs;
    const initRequest = conn.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        plan: {},
      },
      clientInfo: { name: "nous-node-agent", version: "0.9.0" },
    });
    initRequest.catch(() => undefined);

    let initTimer: NodeJS.Timeout | undefined;
    let onInitAbort: (() => void) | undefined;
    try {
      const init = await Promise.race([
        initRequest,
        spawnErrorPromise,
        new Promise<never>((_, reject) => {
          initTimer = setTimeout(() => {
            reject(
              new Error(
                `ACP warm prewarm initialize timeout (${initTimeoutMs}ms) for ${spec.providerId}`,
              ),
            );
          }, initTimeoutMs);
          initTimer.unref?.();
          onInitAbort = () => {
            reject(new Error(`ACP warm prewarm aborted during initialize for ${spec.providerId}`));
          };
          if (signal.aborted) {
            onInitAbort();
          } else {
            signal.addEventListener("abort", onInitAbort, { once: true });
          }
        }),
      ]);

      const initializedAt = this.now();
      (handle as { initResponse: acp.InitializeResponse }).initResponse = init;
      (handle as { initializedAt: number }).initializedAt = initializedAt;
      (handle as { expiresAt: number }).expiresAt = initializedAt + this.idleTtlMs;
      return handle;
    } catch (err) {
      await handle.dispose();
      throw spawnError ?? err;
    } finally {
      if (initTimer) clearTimeout(initTimer);
      if (onInitAbort) signal.removeEventListener("abort", onInitAbort);
    }
  }
}
