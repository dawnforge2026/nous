import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { MobileCuaError } from "../mobile-cua-error.js";
import { findExecutableOnPath, killProcessTree } from "../platform/process-tree.js";
import {
  allocateLoopbackEphemeralPort,
  assertLoopbackDriverHost,
  buildSanitizedMobileDriverEnv,
  delayAbortable,
  terminateChildProcessSafely,
} from "./shared.js";

export const DEFAULT_SCRCPY_SERVER_VERSION = "2.7";
export const DEFAULT_SCRCPY_REMOTE_JAR_PATH = "/data/local/tmp/nous-scrcpy-server.jar";
export const DEFAULT_SCRCPY_IDLE_TTL_MS = 60_000;
export const DEFAULT_SCRCPY_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Genymobile scrcpy v2/v3 control message opcodes (Apache-2.0 protocol specification).
 */
export const SCRCPY_CONTROL_MSG_TYPE = Object.freeze({
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  BACK_OR_SCREEN_ON: 4,
  SET_CLIPBOARD: 9,
} as const);

export const ANDROID_KEYEVENT_ACTION_DOWN = 0;
export const ANDROID_KEYEVENT_ACTION_UP = 1;
export const ANDROID_MOTIONEVENT_ACTION_DOWN = 0;
export const ANDROID_MOTIONEVENT_ACTION_UP = 1;
export const ANDROID_MOTIONEVENT_ACTION_MOVE = 2;
export const SCRCPY_POINTER_ID_GENERIC_FINGER = -2n;

function clampU16(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(0xffff, Math.round(val)));
}

function clampI32(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(-0x80000000, Math.min(0x7fffffff, Math.round(val)));
}

function floatToU16FixedPoint(value: number): number {
  const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  return Math.round(clamped * 0xffff);
}

function floatToI16FixedPoint(value: number): number {
  const clamped = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
  if (clamped >= 1) return 0x7fff;
  if (clamped <= -1) return -0x8000;
  return Math.round(clamped * 0x7fff);
}

/**
 * Encodes a scrcpy v2/v3 `INJECT_KEYCODE` control packet (14 bytes, big-endian).
 */
export function encodeScrcpyInjectKeycode(params: {
  action: 0 | 1;
  keycode: number;
  repeat?: number;
  metastate?: number;
}): Buffer {
  const buf = Buffer.allocUnsafe(14);
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE, 0);
  buf.writeUInt8(params.action, 1);
  buf.writeInt32BE(clampI32(params.keycode), 2);
  buf.writeInt32BE(clampI32(params.repeat ?? 0), 6);
  buf.writeInt32BE(clampI32(params.metastate ?? 0), 10);
  return buf;
}

/**
 * Encodes a scrcpy v2/v3 `INJECT_TEXT` control packet (`5 + utf8Length` bytes, big-endian).
 */
export function encodeScrcpyInjectText(text: string): Buffer {
  const textBuf = Buffer.from(text, "utf8");
  const buf = Buffer.allocUnsafe(5 + textBuf.byteLength);
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_TEXT, 0);
  buf.writeUInt32BE(textBuf.byteLength, 1);
  textBuf.copy(buf, 5);
  return buf;
}

/**
 * Encodes a scrcpy v2/v3 `INJECT_TOUCH_EVENT` control packet (32 bytes, big-endian).
 */
export function encodeScrcpyInjectTouchEvent(params: {
  action: 0 | 1 | 2;
  pointerId?: bigint;
  x: number;
  y: number;
  screenWidth: number;
  screenHeight: number;
  pressure?: number;
  actionButton?: number;
  buttons?: number;
}): Buffer {
  const buf = Buffer.allocUnsafe(32);
  const defaultPressure = params.action === ANDROID_MOTIONEVENT_ACTION_UP ? 0 : 1;
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT, 0);
  buf.writeUInt8(params.action, 1);
  buf.writeBigInt64BE(params.pointerId ?? SCRCPY_POINTER_ID_GENERIC_FINGER, 2);
  buf.writeInt32BE(clampI32(params.x), 10);
  buf.writeInt32BE(clampI32(params.y), 14);
  buf.writeUInt16BE(clampU16(params.screenWidth), 18);
  buf.writeUInt16BE(clampU16(params.screenHeight), 20);
  buf.writeUInt16BE(floatToU16FixedPoint(params.pressure ?? defaultPressure), 22);
  buf.writeInt32BE(clampI32(params.actionButton ?? 0), 24);
  buf.writeInt32BE(clampI32(params.buttons ?? 0), 28);
  return buf;
}

/**
 * Encodes a scrcpy v2/v3 `INJECT_SCROLL_EVENT` control packet (21 bytes, big-endian).
 */
export function encodeScrcpyInjectScrollEvent(params: {
  x: number;
  y: number;
  screenWidth: number;
  screenHeight: number;
  hscroll: number;
  vscroll: number;
  buttons?: number;
}): Buffer {
  const buf = Buffer.allocUnsafe(21);
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT, 0);
  buf.writeInt32BE(clampI32(params.x), 1);
  buf.writeInt32BE(clampI32(params.y), 5);
  buf.writeUInt16BE(clampU16(params.screenWidth), 9);
  buf.writeUInt16BE(clampU16(params.screenHeight), 11);
  buf.writeInt16BE(floatToI16FixedPoint(params.hscroll), 13);
  buf.writeInt16BE(floatToI16FixedPoint(params.vscroll), 15);
  buf.writeInt32BE(clampI32(params.buttons ?? 0), 17);
  return buf;
}

/**
 * Encodes a scrcpy v2/v3 `SET_CLIPBOARD` control packet (`14 + utf8Length` bytes, big-endian).
 */
export function encodeScrcpySetClipboard(params: {
  text: string;
  paste?: boolean;
  sequence?: bigint;
}): Buffer {
  const textBuf = Buffer.from(params.text, "utf8");
  const buf = Buffer.allocUnsafe(14 + textBuf.byteLength);
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD, 0);
  buf.writeBigUInt64BE(params.sequence ?? 1n, 1);
  buf.writeUInt8(params.paste ? 1 : 0, 9);
  buf.writeUInt32BE(textBuf.byteLength, 10);
  textBuf.copy(buf, 14);
  return buf;
}

/**
 * Encodes a scrcpy v2/v3 `BACK_OR_SCREEN_ON` control packet (2 bytes).
 */
export function encodeScrcpyBackOrScreenOn(action: 0 | 1): Buffer {
  return Buffer.from([SCRCPY_CONTROL_MSG_TYPE.BACK_OR_SCREEN_ON, action]);
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a user-provided local `scrcpy-server` jar path from constructor options
 * or `NOUS_SCRCPY_SERVER_PATH`. Returns `null` when unset or missing.
 */
export function resolveScrcpyServerJarPath(opts: {
  scrcpyServerPath?: string | null;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
} = {}): string | null {
  const raw =
    opts.scrcpyServerPath !== undefined
      ? opts.scrcpyServerPath
      : (opts.env ?? process.env).NOUS_SCRCPY_SERVER_PATH ?? null;
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const check = opts.fileExists ?? isExistingRegularFile;
  return check(trimmed) ? trimmed : null;
}

function computeFileSha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export interface ScrcpySubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ScrcpyAdbWireFallback {
  shell(
    serial: string,
    command: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string>;
  doubleTap?(
    serial: string,
    x: number,
    y: number,
    opts?: { delayMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void>;
  typeText?(
    serial: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void>;
}

export interface AndroidScrcpyHotDriverOptions {
  serial: string;
  /** Local path to a user-provided/pinned Apache-2.0 `scrcpy-server` jar (or `NOUS_SCRCPY_SERVER_PATH`). */
  scrcpyServerPath?: string | null;
  /** Optional expected SHA-256 hex digest of `scrcpy-server` jar (or `NOUS_SCRCPY_SERVER_SHA256`). */
  expectedSha256?: string;
  /** Scrcpy server version argument passed to `com.genymobile.scrcpy.Server` (or `NOUS_SCRCPY_SERVER_VERSION`, default `"2.7"`). */
  scrcpyVersion?: string;
  /** Loopback host for the forwarded scrcpy TCP control channel (default `"127.0.0.1"`). */
  host?: string;
  /** Fixed local loopback TCP port (omitted / `0` allocates a free ephemeral loopback port). */
  localPort?: number;
  /** Device screen dimensions in pixels (used for `INJECT_TOUCH_EVENT` / `INJECT_SCROLL_EVENT`). */
  screenSize?: { width: number; height: number };
  /** Path to `adb` CLI binary for pushing jar & starting `app_process` server. */
  adbBin?: string | null;
  /** Optional fallback `AdbWireClient`-compatible client when jar is absent or scrcpy fails. */
  adbWireFallback?: ScrcpyAdbWireFallback;
  /** Idle TTL (ms) before automatically tearing down the scrcpy control channel (default 60_000 ms). */
  idleTtlMs?: number;
  /** Timeout (ms) waiting for scrcpy server socket connect (default 5_000 ms). */
  connectTimeoutMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
  runSubprocess?: (
    command: string,
    args: readonly string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<ScrcpySubprocessResult>;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  killTree?: (pid: number, graceMs?: number) => Promise<void>;
}

export interface ScrcpyActionResult {
  driverUsed: "scrcpy" | "adb_wire";
}

function escapeSingleQuoted(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function defaultRunAdbSubprocess(
  command: string,
  args: readonly string[],
  opts: { timeoutMs?: number; signal?: AbortSignal; platform?: NodeJS.Platform; killTree?: (pid: number, graceMs?: number) => Promise<void> } = {},
): Promise<ScrcpySubprocessResult> {
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
  if (opts.signal?.aborted) {
    return Promise.reject(new MobileCuaError("DRIVER_UNAVAILABLE", `adb "${command}" aborted`));
  }
  return new Promise<ScrcpySubprocessResult>((resolveRun, rejectRun) => {
    const child = spawn(command, [...args], {
      shell: false,
      detached: (opts.platform ?? process.platform) !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedMobileDriverEnv(process.env, { platform: opts.platform }),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const failWithKill = async (reason: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      await terminateChildProcessSafely(child, { killTree: opts.killTree });
      rejectRun(new MobileCuaError("DRIVER_UNAVAILABLE", reason));
    };
    const onAbort = () => {
      void failWithKill(`adb "${command}" aborted`);
    };
    const timer = setTimeout(() => {
      void failWithKill(`adb "${command}" timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(new MobileCuaError("DRIVER_UNAVAILABLE", `Failed to spawn adb: ${err.message}`));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Pure-Node loopback Android `scrcpy-server` binary control hot channel (`<20ms` touch/key/scroll/clipboard).
 *
 * Strictly enforces loopback-only sockets (`127.0.0.1` / `[::1]` / `localhost`), never bundles vendor
 * binaries (reads a user-provided local jar via `NOUS_SCRCPY_SERVER_PATH` with optional SHA-256 pinning),
 * tears down cleanly via Windows `EBUSY`-safe `killProcessTree` + `"close"`, and falls back transparently
 * to `adb_wire` whenever the jar is absent or unavailable.
 */
export class AndroidScrcpyHotDriver {
  public readonly serial: string;
  public readonly host: string;
  private readonly scrcpyServerPath: string | null;
  private readonly expectedSha256?: string;
  private readonly scrcpyVersion: string;
  private readonly configuredLocalPort?: number;
  private readonly adbBin: string | null;
  private readonly adbWireFallback?: ScrcpyAdbWireFallback;
  private readonly idleTtlMs: number;
  private readonly connectTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly runSubprocess: NonNullable<AndroidScrcpyHotDriverOptions["runSubprocess"]>;
  private readonly spawnProcess: NonNullable<AndroidScrcpyHotDriverOptions["spawnProcess"]>;
  private readonly killTree: (pid: number, graceMs?: number) => Promise<void>;

  private screenSize: { width: number; height: number };
  private socket: Socket | null = null;
  private serverChild: ChildProcess | null = null;
  private activeLocalPort: number | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private clipboardSeq = 1n;
  private connectingPromise: Promise<void> | null = null;
  private disposingPromise: Promise<void> | null = null;

  constructor(opts: AndroidScrcpyHotDriverOptions) {
    const cleanSerial = opts.serial.trim();
    if (!cleanSerial || /[\0\r\n]/.test(cleanSerial)) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid Android device serial "${opts.serial}"`);
    }
    this.serial = cleanSerial;
    this.host = assertLoopbackDriverHost(opts.host ?? "127.0.0.1");
    this.platform = opts.platform ?? process.platform;
    const env = opts.env ?? process.env;
    this.scrcpyServerPath = resolveScrcpyServerJarPath({
      scrcpyServerPath: opts.scrcpyServerPath,
      env,
      fileExists: opts.fileExists,
    });
    const rawSha = opts.expectedSha256 ?? env.NOUS_SCRCPY_SERVER_SHA256;
    this.expectedSha256 = rawSha?.trim() ? rawSha.trim().toLowerCase() : undefined;
    const rawVersion = opts.scrcpyVersion ?? env.NOUS_SCRCPY_SERVER_VERSION;
    this.scrcpyVersion = rawVersion?.trim() || DEFAULT_SCRCPY_SERVER_VERSION;
    if (opts.localPort !== undefined && opts.localPort !== 0) {
      if (!Number.isInteger(opts.localPort) || opts.localPort < 1 || opts.localPort > 65535) {
        throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid scrcpy localPort: ${opts.localPort}`);
      }
      this.configuredLocalPort = opts.localPort;
    }
    this.screenSize = opts.screenSize ?? { width: 1080, height: 2400 };
    this.adbBin = opts.adbBin !== undefined ? opts.adbBin : findExecutableOnPath("adb");
    this.adbWireFallback = opts.adbWireFallback;
    this.idleTtlMs = Math.max(50, opts.idleTtlMs ?? DEFAULT_SCRCPY_IDLE_TTL_MS);
    this.connectTimeoutMs = Math.max(200, opts.connectTimeoutMs ?? DEFAULT_SCRCPY_CONNECT_TIMEOUT_MS);
    this.killTree = opts.killTree ?? killProcessTree;
    this.runSubprocess =
      opts.runSubprocess ??
      ((command, args, runOpts) =>
        defaultRunAdbSubprocess(command, args, {
          ...runOpts,
          platform: this.platform,
          killTree: this.killTree,
        }));
    this.spawnProcess =
      opts.spawnProcess ??
      ((command, args, env) =>
        spawn(command, [...args], {
          shell: false,
          detached: this.platform !== "win32",
          stdio: ["ignore", "ignore", "pipe"],
          env,
        }));
  }

  public isAvailable(): boolean {
    return Boolean(this.scrcpyServerPath && this.adbBin);
  }

  public isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  public getServerJarPath(): string | null {
    return this.scrcpyServerPath;
  }

  public getServerVersion(): string {
    return this.scrcpyVersion;
  }

  public setScreenSize(width: number, height: number): void {
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      this.screenSize = { width: Math.round(width), height: Math.round(height) };
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.dispose();
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  private async openControlSocket(
    port: number,
    opts?: { expectDummyByte?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Socket> {
    const timeoutMs = Math.max(150, opts?.timeoutMs ?? this.connectTimeoutMs);
    const deadline = Date.now() + timeoutMs;

    let lastErr: Error | null = null;
    while (Date.now() < deadline) {
      if (opts?.signal?.aborted) {
        throw new MobileCuaError("DRIVER_UNAVAILABLE", "scrcpy control socket connect aborted");
      }
      try {
        const socket = await new Promise<Socket>((resolveSock, rejectSock) => {
          const remaining = Math.max(50, deadline - Date.now());
          const s = createConnection({ host: this.host, port });
          s.setNoDelay(true);
          let settled = false;
          const cleanup = () => {
            clearTimeout(timer);
            opts?.signal?.removeEventListener("abort", onAbort);
            s.removeListener("connect", onConnect);
            s.removeListener("error", onError);
          };
          const onConnect = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveSock(s);
          };
          const onError = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            s.destroy();
            rejectSock(err);
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            s.destroy();
            rejectSock(new MobileCuaError("DRIVER_UNAVAILABLE", "scrcpy connect aborted"));
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            s.destroy();
            rejectSock(new Error(`Timed out connecting to scrcpy socket ${this.host}:${port}`));
          }, remaining);
          timer.unref?.();
          s.once("connect", onConnect);
          s.once("error", onError);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });

        if (opts?.expectDummyByte !== false) {
          await new Promise<void>((resolveByte, rejectByte) => {
            const remaining = Math.max(50, deadline - Date.now());
            let settled = false;
            const cleanup = () => {
              clearTimeout(timer);
              opts?.signal?.removeEventListener("abort", onAbort);
              socket.removeListener("data", onData);
              socket.removeListener("error", onErr);
              socket.removeListener("close", onClose);
            };
            const onData = (chunk: Buffer) => {
              if (settled || chunk.byteLength === 0) return;
              settled = true;
              cleanup();
              resolveByte();
            };
            const onErr = (err: Error) => {
              if (settled) return;
              settled = true;
              cleanup();
              socket.destroy();
              rejectByte(err);
            };
            const onClose = () => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectByte(new Error("scrcpy control socket closed before dummy byte handshake"));
            };
            const onAbort = () => {
              if (settled) return;
              settled = true;
              cleanup();
              socket.destroy();
              rejectByte(new MobileCuaError("DRIVER_UNAVAILABLE", "scrcpy handshake aborted"));
            };
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              cleanup();
              socket.destroy();
              rejectByte(new Error("Timed out waiting for scrcpy dummy byte"));
            }, remaining);
            timer.unref?.();
            socket.on("data", onData);
            socket.once("error", onErr);
            socket.once("close", onClose);
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }

        return socket;
      } catch (err) {
        if (err instanceof MobileCuaError) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (Date.now() + 50 >= deadline) break;
        await delayAbortable(50, opts?.signal);
      }
    }
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Failed to connect scrcpy control channel on ${this.host}:${port}: ${lastErr?.message ?? "timeout"}`,
    );
  }

  /**
   * Connects directly to an already-forwarded loopback scrcpy control socket (e.g. for testing
   * or pre-forwarded channels). Loopback-only host is enforced at construction time.
   */
  public async connectToForwardedPort(
    port: number,
    opts?: { expectDummyByte?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid scrcpy control port: ${port}`);
    }
    if (this.socket && !this.socket.destroyed) {
      this.resetIdleTimer();
      return;
    }
    const socket = await this.openControlSocket(port, opts);
    this.attachControlSocket(socket);
  }

  private attachControlSocket(socket: Socket): void {
    this.socket = socket;
    socket.on("error", () => {
      if (this.socket === socket) {
        this.socket = null;
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
      }
    });
    this.resetIdleTimer();
  }

  /**
   * Pushes the user-provided `scrcpy-server` jar to `/data/local/tmp`, configures loopback
   * `adb forward`, launches the scrcpy control server, and connects the pure-Node TCP control channel.
   */
  public async connect(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      this.resetIdleTimer();
      return;
    }
    if (this.connectingPromise) {
      await this.connectingPromise;
      return;
    }
    if (!this.scrcpyServerPath) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "scrcpy-server jar path not configured (set NOUS_SCRCPY_SERVER_PATH)",
      );
    }
    if (!this.adbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "adb binary unavailable for scrcpy startup");
    }

    const runConnect = async () => {
      if (this.expectedSha256) {
        const actual = computeFileSha256(this.scrcpyServerPath!);
        if (actual.toLowerCase() !== this.expectedSha256) {
          throw new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `scrcpy-server jar SHA-256 mismatch (expected ${this.expectedSha256}, got ${actual})`,
          );
        }
      }

      const timeoutMs = opts?.timeoutMs ?? this.connectTimeoutMs;
      const scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, "0");
      const localPort = this.configuredLocalPort ?? (await allocateLoopbackEphemeralPort(this.host));

      const pushRes = await this.runSubprocess(
        this.adbBin!,
        ["-s", this.serial, "push", this.scrcpyServerPath!, DEFAULT_SCRCPY_REMOTE_JAR_PATH],
        { timeoutMs: Math.max(timeoutMs, 10_000), signal: opts?.signal },
      );
      if (pushRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `adb push scrcpy-server failed: ${pushRes.stderr.trim() || pushRes.stdout.trim() || `exit ${pushRes.exitCode}`}`,
        );
      }

      const fwdRes = await this.runSubprocess(
        this.adbBin!,
        ["-s", this.serial, "forward", `tcp:${localPort}`, `localabstract:scrcpy_${scid}`],
        { timeoutMs, signal: opts?.signal },
      );
      if (fwdRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `adb forward for scrcpy failed: ${fwdRes.stderr.trim() || fwdRes.stdout.trim() || `exit ${fwdRes.exitCode}`}`,
        );
      }
      this.activeLocalPort = localPort;

      const env = buildSanitizedMobileDriverEnv(process.env, { platform: this.platform });
      const serverCmd = [
        `CLASSPATH=${DEFAULT_SCRCPY_REMOTE_JAR_PATH}`,
        "app_process",
        "/",
        "com.genymobile.scrcpy.Server",
        this.scrcpyVersion,
        `scid=${scid}`,
        "tunnel_forward=true",
        "video=false",
        "audio=false",
        "control=true",
        "cleanup=false",
        "send_device_meta=false",
        "send_dummy_byte=true",
      ].join(" ");
      const child = this.spawnProcess(this.adbBin!, ["-s", this.serial, "shell", serverCmd], env);
      child.stderr?.resume();
      this.serverChild = child;

      try {
        const socket = await this.openControlSocket(localPort, {
          expectDummyByte: true,
          timeoutMs,
          signal: opts?.signal,
        });
        this.attachControlSocket(socket);
      } catch (err) {
        await this.dispose();
        throw err;
      }
    };

    this.connectingPromise = runConnect().finally(() => {
      this.connectingPromise = null;
    });
    await this.connectingPromise;
  }

  private async writePacket(packet: Buffer): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "scrcpy control socket is not connected");
    }
    this.resetIdleTimer();
    await new Promise<void>((resolveWrite, rejectWrite) => {
      socket.write(packet, (err) => {
        if (err) {
          rejectWrite(
            new MobileCuaError("DRIVER_UNAVAILABLE", `scrcpy control write failed: ${err.message}`),
          );
        } else {
          resolveWrite();
        }
      });
    });
  }

  private async ensureScrcpyOrFallback(
    opts: { timeoutMs?: number; signal?: AbortSignal } | undefined,
    scrcpyFn: () => Promise<void>,
    adbWireFn: (adb: ScrcpyAdbWireFallback) => Promise<void>,
  ): Promise<ScrcpyActionResult> {
    if (this.isConnected() || this.isAvailable()) {
      try {
        if (!this.isConnected()) {
          await this.connect(opts);
        }
        await scrcpyFn();
        return { driverUsed: "scrcpy" };
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        if (!this.adbWireFallback) throw err;
      }
    }

    if (!this.adbWireFallback) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "scrcpy hot channel unavailable and no adb_wire fallback configured",
      );
    }
    await adbWireFn(this.adbWireFallback);
    return { driverUsed: "adb_wire" };
  }

  public async tap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        const down = encodeScrcpyInjectTouchEvent({
          action: ANDROID_MOTIONEVENT_ACTION_DOWN,
          x: rx,
          y: ry,
          screenWidth: this.screenSize.width,
          screenHeight: this.screenSize.height,
          pressure: 1,
        });
        const up = encodeScrcpyInjectTouchEvent({
          action: ANDROID_MOTIONEVENT_ACTION_UP,
          x: rx,
          y: ry,
          screenWidth: this.screenSize.width,
          screenHeight: this.screenSize.height,
          pressure: 0,
        });
        await this.writePacket(Buffer.concat([down, up]));
      },
      async (adb) => {
        await adb.shell(this.serial, `input tap ${rx} ${ry}`, opts);
      },
    );
  }

  public async doubleTap(
    x: number,
    y: number,
    opts?: { delayMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const delayMs = Math.max(10, Math.min(180, opts?.delayMs ?? 45));
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        const down = encodeScrcpyInjectTouchEvent({
          action: ANDROID_MOTIONEVENT_ACTION_DOWN,
          x: rx,
          y: ry,
          screenWidth: this.screenSize.width,
          screenHeight: this.screenSize.height,
          pressure: 1,
        });
        const up = encodeScrcpyInjectTouchEvent({
          action: ANDROID_MOTIONEVENT_ACTION_UP,
          x: rx,
          y: ry,
          screenWidth: this.screenSize.width,
          screenHeight: this.screenSize.height,
          pressure: 0,
        });
        const tapPair = Buffer.concat([down, up]);
        await this.writePacket(tapPair);
        await delayAbortable(delayMs, opts?.signal);
        await this.writePacket(tapPair);
      },
      async (adb) => {
        if (adb.doubleTap) {
          await adb.doubleTap(this.serial, rx, ry, opts);
        } else {
          await adb.shell(
            this.serial,
            `(input tap ${rx} ${ry}) & p1=$!; sleep ${(delayMs / 1000).toFixed(3)}; input tap ${rx} ${ry}; wait $p1`,
            opts,
          );
        }
      },
    );
  }

  public async longPress(
    x: number,
    y: number,
    durationMs = 800,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const clampedMs = Math.max(150, Math.min(5_000, Math.round(durationMs)));
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        await this.writePacket(
          encodeScrcpyInjectTouchEvent({
            action: ANDROID_MOTIONEVENT_ACTION_DOWN,
            x: rx,
            y: ry,
            screenWidth: this.screenSize.width,
            screenHeight: this.screenSize.height,
            pressure: 1,
          }),
        );
        await delayAbortable(clampedMs, opts?.signal);
        await this.writePacket(
          encodeScrcpyInjectTouchEvent({
            action: ANDROID_MOTIONEVENT_ACTION_UP,
            x: rx,
            y: ry,
            screenWidth: this.screenSize.width,
            screenHeight: this.screenSize.height,
            pressure: 0,
          }),
        );
      },
      async (adb) => {
        await adb.shell(this.serial, `input swipe ${rx} ${ry} ${rx} ${ry} ${clampedMs}`, opts);
      },
    );
  }

  public async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 300,
    opts?: { steps?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const rx1 = Math.round(x1);
    const ry1 = Math.round(y1);
    const rx2 = Math.round(x2);
    const ry2 = Math.round(y2);
    const clampedMs = Math.max(50, Math.min(5_000, Math.round(durationMs)));
    const steps = Math.max(2, Math.min(20, opts?.steps ?? 8));
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        await this.writePacket(
          encodeScrcpyInjectTouchEvent({
            action: ANDROID_MOTIONEVENT_ACTION_DOWN,
            x: rx1,
            y: ry1,
            screenWidth: this.screenSize.width,
            screenHeight: this.screenSize.height,
            pressure: 1,
          }),
        );
        const stepDelayMs = Math.max(5, Math.round(clampedMs / steps));
        for (let i = 1; i <= steps; i += 1) {
          await delayAbortable(stepDelayMs, opts?.signal);
          const t = i / steps;
          await this.writePacket(
            encodeScrcpyInjectTouchEvent({
              action: ANDROID_MOTIONEVENT_ACTION_MOVE,
              x: Math.round(rx1 + (rx2 - rx1) * t),
              y: Math.round(ry1 + (ry2 - ry1) * t),
              screenWidth: this.screenSize.width,
              screenHeight: this.screenSize.height,
              pressure: 1,
            }),
          );
        }
        await this.writePacket(
          encodeScrcpyInjectTouchEvent({
            action: ANDROID_MOTIONEVENT_ACTION_UP,
            x: rx2,
            y: ry2,
            screenWidth: this.screenSize.width,
            screenHeight: this.screenSize.height,
            pressure: 0,
          }),
        );
      },
      async (adb) => {
        await adb.shell(this.serial, `input swipe ${rx1} ${ry1} ${rx2} ${ry2} ${clampedMs}`, opts);
      },
    );
  }

  public async scroll(
    x: number,
    y: number,
    hscroll: number,
    vscroll: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        await this.writePacket(
          encodeScrcpyInjectScrollEvent({
            x: rx,
            y: ry,
            screenWidth: this.screenSize.width,
            screenHeight: this.screenSize.height,
            hscroll,
            vscroll,
          }),
        );
      },
      async (adb) => {
        const dy = Math.round(vscroll * 400);
        const dx = Math.round(hscroll * 400);
        await adb.shell(this.serial, `input swipe ${rx} ${ry} ${rx + dx} ${ry + dy} 250`, opts);
      },
    );
  }

  public async pressKey(
    keycode: number,
    opts?: { metastate?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    if (!Number.isInteger(keycode) || keycode <= 0) {
      throw new MobileCuaError("UNSUPPORTED_ACTION", `Invalid Android keycode: ${keycode}`);
    }
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        const down = encodeScrcpyInjectKeycode({
          action: ANDROID_KEYEVENT_ACTION_DOWN,
          keycode,
          metastate: opts?.metastate ?? 0,
        });
        const up = encodeScrcpyInjectKeycode({
          action: ANDROID_KEYEVENT_ACTION_UP,
          keycode,
          metastate: opts?.metastate ?? 0,
        });
        await this.writePacket(Buffer.concat([down, up]));
      },
      async (adb) => {
        await adb.shell(this.serial, `input keyevent ${keycode}`, opts);
      },
    );
  }

  public async setClipboard(
    text: string,
    paste = false,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        const seq = this.clipboardSeq++;
        await this.writePacket(encodeScrcpySetClipboard({ text, paste, sequence: seq }));
      },
      async (adb) => {
        const cmd = paste
          ? `cmd clipboard set-text ${escapeSingleQuoted(text)} >/dev/null 2>&1 && input keyevent 279`
          : `cmd clipboard set-text ${escapeSingleQuoted(text)}`;
        await adb.shell(this.serial, cmd, opts);
      },
    );
  }

  public async typeText(
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScrcpyActionResult> {
    const hasNonAscii = /[^\x00-\x7F]/.test(text);
    return this.ensureScrcpyOrFallback(
      opts,
      async () => {
        if (hasNonAscii) {
          const seq = this.clipboardSeq++;
          await this.writePacket(encodeScrcpySetClipboard({ text, paste: true, sequence: seq }));
        } else {
          await this.writePacket(encodeScrcpyInjectText(text));
        }
      },
      async (adb) => {
        if (adb.typeText) {
          await adb.typeText(this.serial, text, opts);
        } else {
          const escaped = escapeSingleQuoted(text.replace(/ /g, "%s"));
          await adb.shell(this.serial, `input text ${escaped}`, opts);
        }
      },
    );
  }

  /**
   * Cleanly closes the scrcpy TCP socket, removes loopback `adb forward`, and terminates
   * the background server process using Windows `EBUSY`-safe `killProcessTree` + `"close"`.
   */
  public async dispose(): Promise<void> {
    if (this.disposingPromise) {
      await this.disposingPromise;
      return;
    }

    const doDispose = async () => {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      const sock = this.socket;
      this.socket = null;
      if (sock) {
        sock.removeAllListeners();
        sock.on("error", () => undefined);
        sock.destroy();
      }

      const child = this.serverChild;
      this.serverChild = null;
      if (child) {
        await terminateChildProcessSafely(child, { killTree: this.killTree });
      }

      const port = this.activeLocalPort;
      this.activeLocalPort = null;
      if (port !== null && this.adbBin) {
        await this.runSubprocess(
          this.adbBin,
          ["-s", this.serial, "forward", "--remove", `tcp:${port}`],
          { timeoutMs: 3_000 },
        ).catch(() => undefined);
      }
    };

    this.disposingPromise = doDispose().finally(() => {
      this.disposingPromise = null;
    });
    await this.disposingPromise;
  }
}
