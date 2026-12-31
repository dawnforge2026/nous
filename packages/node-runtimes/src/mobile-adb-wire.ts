import { createConnection, type Socket } from "node:net";
import {
  isLoopbackMobileHost,
  type MobileCuaDeviceKind,
  type MobileCuaDeviceState,
} from "@nous/protocol";
import { MobileCuaError } from "./mobile-cua-error.js";

export * from "./mobile-drivers/android-scrcpy-driver.js";

export const DEFAULT_ADB_WIRE_HOST = "127.0.0.1";
export const DEFAULT_ADB_WIRE_PORT = 5037;
export const DEFAULT_ADB_WIRE_TIMEOUT_MS = 10_000;
export const DEFAULT_ADB_MAX_TEXT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ADB_MAX_BINARY_BYTES = 4 * 1024 * 1024;

export interface AdbWireClientOptions {
  host?: string;
  port?: number;
  defaultTimeoutMs?: number;
}

export interface AdbWireRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface AdbWireDeviceEntry {
  deviceId: string;
  state: MobileCuaDeviceState;
  kind: MobileCuaDeviceKind;
  name: string;
  product?: string;
  model?: string;
  device?: string;
  transportId?: string;
}

/**
 * Validates that an ADB host is strictly loopback (`127.0.0.0/8`, `localhost`, or `::1`).
 * Fails closed with `INSECURE_DRIVER_URL_BLOCKED` on any non-loopback address.
 */
export function assertLoopbackMobileHost(host: string): string {
  const trimmed = host.trim();
  if (!isLoopbackMobileHost(trimmed)) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Refusing non-loopback mobile ADB host "${trimmed}"; only 127.0.0.1, localhost, or ::1 are allowed`,
    );
  }
  return trimmed.replace(/^\[|\]$/g, "");
}

/**
 * Safely single-quotes a value for Android `/system/bin/sh`, rejecting NUL bytes.
 */
export function escapeAdbShellSingleQuoted(value: string): string {
  if (value.includes("\0")) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "ADB shell argument must not contain NUL bytes");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Returns `true` if `text` contains non-ASCII/Unicode characters that `adb shell input text` drops.
 */
export function hasNonAsciiAdbText(text: string): boolean {
  return /[^\x00-\x7F]/.test(text);
}

/**
 * Builds a single-shell-invocation Android double-tap command that overlaps the two Dalvik
 * `input tap` cold starts with a bounded stagger (`20..120ms`, default `50ms`) so both taps
 * land well within Android's ~300ms `ViewConfiguration.getDoubleTapTimeout()` window.
 */
export function buildAdbDoubleTapShellCommand(x: number, y: number, delayMs = 50): string {
  const rx = Math.max(0, Math.round(x));
  const ry = Math.max(0, Math.round(y));
  const clampedDelayMs = Math.max(20, Math.min(120, Math.round(delayMs)));
  const delaySec = (clampedDelayMs / 1000).toFixed(3);
  return `(input tap ${rx} ${ry}) & p1=$!; sleep ${delaySec}; input tap ${rx} ${ry}; wait $p1`;
}

/**
 * Builds a safe Android text input shell command:
 * - Pure ASCII uses standard `input text '<space-as-%s>'`.
 * - Non-ASCII/Unicode uses clipboard (`cmd clipboard set-text` + `KEYCODE_PASTE` 279) with
 *   base64 `ADB_INPUT_B64` broadcast fallback, preventing shell injection and Unicode loss.
 */
export function buildAdbInputTextShellCommand(
  text: string,
  opts: { preferBroadcast?: boolean } = {},
): string {
  if (text.includes("\0")) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "ADB text input must not contain NUL bytes");
  }
  if (!hasNonAsciiAdbText(text)) {
    const escaped = escapeAdbShellSingleQuoted(text.replace(/ /g, "%s"));
    return `input text ${escaped}`;
  }
  const b64 = Buffer.from(text, "utf8").toString("base64");
  if (opts.preferBroadcast) {
    return `am broadcast -a ADB_INPUT_B64 --es msg ${b64}`;
  }
  const safeQuoted = escapeAdbShellSingleQuoted(text);
  return `(cmd clipboard set-text ${safeQuoted} >/dev/null 2>&1 && input keyevent 279) || am broadcast -a ADB_INPUT_B64 --es msg ${b64}`;
}

/**
 * Encodes an official ADB Server Wire Protocol length-prefixed command frame:
 * 4 lowercase hex ASCII bytes of UTF-8 byte length followed by the payload.
 */
export function encodeAdbWireFrame(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  if (body.byteLength > 0xffff) {
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `ADB wire command exceeds 65535-byte frame limit (${body.byteLength} bytes)`,
    );
  }
  const prefix = body.byteLength.toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(prefix, "ascii"), body]);
}

function mapAdbFailMessageToError(serial: string | undefined, message: string): MobileCuaError {
  const lower = message.toLowerCase();
  if (lower.includes("unauthorized")) {
    return new MobileCuaError(
      "DEVICE_UNAUTHORIZED",
      serial ? `Android device "${serial}" is unauthorized (${message})` : message,
    );
  }
  if (lower.includes("offline")) {
    return new MobileCuaError(
      "DEVICE_OFFLINE",
      serial ? `Android device "${serial}" is offline (${message})` : message,
    );
  }
  if (lower.includes("not found") || lower.includes("no devices")) {
    return new MobileCuaError(
      "DEVICE_NOT_FOUND",
      serial ? `Android device "${serial}" not found (${message})` : message,
    );
  }
  return new MobileCuaError("DRIVER_UNAVAILABLE", `ADB wire FAIL: ${message}`);
}

function mapAdbDeviceState(rawState: string): MobileCuaDeviceState {
  switch (rawState.trim().toLowerCase()) {
    case "device":
      return "online";
    case "offline":
      return "offline";
    case "unauthorized":
      return "unauthorized";
    default:
      return "unknown";
  }
}

function inferAndroidDeviceKind(serial: string, model?: string, product?: string): MobileCuaDeviceKind {
  const lowerSerial = serial.toLowerCase();
  const lowerModel = (model ?? "").toLowerCase();
  const lowerProduct = (product ?? "").toLowerCase();
  if (
    lowerSerial.startsWith("emulator-") ||
    lowerModel.includes("sdk_gphone") ||
    lowerModel.includes("emulator") ||
    lowerProduct.includes("sdk_gphone") ||
    lowerProduct.includes("emulator")
  ) {
    return "emulator";
  }
  return "real";
}

export function parseAdbDevicesLongOutput(raw: string): AdbWireDeviceEntry[] {
  const entries: AdbWireDeviceEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices")) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 2) continue;
    const serial = tokens[0]!;
    const rawState = tokens[1]!;
    let product: string | undefined;
    let model: string | undefined;
    let device: string | undefined;
    let transportId: string | undefined;
    for (const tok of tokens.slice(2)) {
      const colonIdx = tok.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = tok.slice(0, colonIdx);
      const val = tok.slice(colonIdx + 1);
      if (!val) continue;
      if (key === "product") product = val;
      else if (key === "model") model = val;
      else if (key === "device") device = val;
      else if (key === "transport_id") transportId = val;
    }
    const kind = inferAndroidDeviceKind(serial, model, product);
    const name = model ? model.replace(/_/g, " ") : serial;
    entries.push({
      deviceId: serial,
      state: mapAdbDeviceState(rawState),
      kind,
      name,
      ...(product ? { product } : {}),
      ...(model ? { model } : {}),
      ...(device ? { device } : {}),
      ...(transportId ? { transportId } : {}),
    });
  }
  return entries;
}

class BufferedSocketReader {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private ended = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.byteLength;
      this.notify();
    });
    socket.on("end", () => {
      this.ended = true;
      this.notify();
    });
    socket.on("close", () => {
      this.ended = true;
      this.notify();
    });
    socket.on("error", (err: Error) => {
      this.error = err;
      this.notify();
    });
  }

  private notify(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private waitForMore(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new Error("ADB wire request aborted"));
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new Error("ADB wire request timed out"));
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.waiter === onMore) {
          this.waiter = null;
        }
      };
      const onMore = () => {
        cleanup();
        if (this.error) reject(this.error);
        else resolve();
      };
      const onAbort = () => {
        cleanup();
        this.socket.destroy();
        reject(new Error("ADB wire request aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        this.socket.destroy();
        reject(new Error("ADB wire request timed out"));
      }, remaining);
      timer.unref?.();
      this.waiter = onMore;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private shiftBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1 && this.chunks[0]!.byteLength === count) {
      const exact = this.chunks.pop()!;
      this.bufferedBytes = 0;
      return exact;
    }
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const needed = count - offset;
      if (head.byteLength <= needed) {
        head.copy(out, offset);
        offset += head.byteLength;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, needed);
        this.chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.bufferedBytes -= count;
    return out;
  }

  public async readExact(
    count: number,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    while (this.bufferedBytes < count) {
      if (this.error) throw this.error;
      if (this.ended) {
        throw new Error(
          `ADB wire connection closed prematurely (expected ${count} bytes, got ${this.bufferedBytes})`,
        );
      }
      await this.waitForMore(deadlineMs, signal);
    }
    return this.shiftBytes(count);
  }

  public async readUntilEof(
    maxBytes: number,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const collected: Buffer[] = [];
    let total = 0;
    while (true) {
      if (this.bufferedBytes > 0) {
        const chunk = this.shiftBytes(this.bufferedBytes);
        total += chunk.byteLength;
        if (total > maxBytes) {
          this.socket.destroy();
          throw new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `ADB wire response exceeded ${maxBytes} byte limit`,
          );
        }
        collected.push(chunk);
      }
      if (this.error) {
        // On some platforms ADB server resets connection right after sending payload on EOF
        const errno = (this.error as NodeJS.ErrnoException).code;
        if (errno === "ECONNRESET" && collected.length > 0) {
          break;
        }
        throw this.error;
      }
      if (this.ended) {
        break;
      }
      await this.waitForMore(deadlineMs, signal);
    }
    return collected.length === 1 ? collected[0]! : Buffer.concat(collected, total);
  }
}

/**
 * Pure-Node zero-spawn Android ADB Server Wire Protocol client (`127.0.0.1:5037`).
 * Executes device discovery, shell commands, and raw binary `exec:screencap -p` streaming
 * directly over loopback TCP without spawning `adb` child processes.
 */
export class AdbWireClient {
  public readonly host: string;
  public readonly port: number;
  private readonly defaultTimeoutMs: number;

  constructor(opts: AdbWireClientOptions = {}) {
    this.host = assertLoopbackMobileHost(opts.host ?? DEFAULT_ADB_WIRE_HOST);
    const port = opts.port ?? DEFAULT_ADB_WIRE_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid ADB wire port: ${port}`);
    }
    this.port = port;
    this.defaultTimeoutMs = Math.max(200, opts.defaultTimeoutMs ?? DEFAULT_ADB_WIRE_TIMEOUT_MS);
  }

  private async openConnection(
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<{ socket: Socket; reader: BufferedSocketReader }> {
    if (signal?.aborted) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "ADB wire connection aborted");
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "ADB wire connect timed out");
    }
    return new Promise((resolveConn, rejectConn) => {
      const socket = createConnection({ host: this.host, port: this.port });
      socket.setNoDelay(true);
      const reader = new BufferedSocketReader(socket);

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
      };
      const onConnect = () => {
        cleanup();
        resolveConn({ socket, reader });
      };
      const onError = (err: Error) => {
        cleanup();
        socket.destroy();
        rejectConn(
          new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `Unable to connect to ADB server at ${this.host}:${this.port}: ${err.message}`,
          ),
        );
      };
      const onAbort = () => {
        cleanup();
        socket.destroy();
        rejectConn(new MobileCuaError("DRIVER_UNAVAILABLE", "ADB wire connection aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        rejectConn(
          new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `Timed out connecting to ADB server at ${this.host}:${this.port}`,
          ),
        );
      }, remaining);
      timer.unref?.();

      socket.once("connect", onConnect);
      socket.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async sendAndExpectOkay(
    socket: Socket,
    reader: BufferedSocketReader,
    command: string,
    deadlineMs: number,
    signal?: AbortSignal,
    serial?: string,
  ): Promise<void> {
    const frame = encodeAdbWireFrame(command);
    await new Promise<void>((resolveWrite, rejectWrite) => {
      socket.write(frame, (err) => {
        if (err) rejectWrite(err);
        else resolveWrite();
      });
    });

    const status = (await reader.readExact(4, deadlineMs, signal)).toString("ascii");
    if (status === "OKAY") {
      return;
    }
    if (status === "FAIL") {
      const lenHex = (await reader.readExact(4, deadlineMs, signal)).toString("ascii");
      const msgLen = Number.parseInt(lenHex, 16);
      const msgBuf =
        Number.isFinite(msgLen) && msgLen > 0
          ? await reader.readExact(Math.min(msgLen, 65536), deadlineMs, signal)
          : Buffer.alloc(0);
      throw mapAdbFailMessageToError(serial, msgBuf.toString("utf8").trim() || "Unknown ADB error");
    }
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Unexpected ADB wire status header "${status}" for command "${command}"`,
    );
  }

  private async readLengthPrefixedString(
    reader: BufferedSocketReader,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const lenHex = (await reader.readExact(4, deadlineMs, signal)).toString("ascii");
    const len = Number.parseInt(lenHex, 16);
    if (!Number.isFinite(len) || len < 0) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `Malformed ADB wire length "${lenHex}"`);
    }
    if (len === 0) return "";
    const payload = await reader.readExact(len, deadlineMs, signal);
    return payload.toString("utf8");
  }

  private async withConnection<T>(
    opts: AdbWireRequestOptions | undefined,
    fn: (socket: Socket, reader: BufferedSocketReader, deadlineMs: number) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = Math.max(200, opts?.timeoutMs ?? this.defaultTimeoutMs);
    const deadlineMs = Date.now() + timeoutMs;
    const { socket, reader } = await this.openConnection(deadlineMs, opts?.signal);
    try {
      return await fn(socket, reader, deadlineMs);
    } catch (err) {
      if (err instanceof MobileCuaError) throw err;
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      socket.destroy();
    }
  }

  public async version(opts?: AdbWireRequestOptions): Promise<number> {
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(socket, reader, "host:version", deadlineMs, opts?.signal);
      const rawHex = await this.readLengthPrefixedString(reader, deadlineMs, opts?.signal);
      const ver = Number.parseInt(rawHex.trim(), 16);
      if (!Number.isFinite(ver)) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Invalid ADB server version response: "${rawHex}"`,
        );
      }
      return ver;
    });
  }

  public async ping(opts?: AdbWireRequestOptions): Promise<boolean> {
    try {
      const ver = await this.version({ timeoutMs: opts?.timeoutMs ?? 1500, signal: opts?.signal });
      return ver > 0;
    } catch {
      return false;
    }
  }

  public async listDevices(opts?: AdbWireRequestOptions): Promise<AdbWireDeviceEntry[]> {
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(socket, reader, "host:devices-l", deadlineMs, opts?.signal);
      const raw = await this.readLengthPrefixedString(reader, deadlineMs, opts?.signal);
      return parseAdbDevicesLongOutput(raw);
    });
  }

  public async shell(
    serial: string,
    command: string,
    opts?: AdbWireRequestOptions,
  ): Promise<string> {
    const cleanSerial = serial.trim();
    if (!cleanSerial) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", "Android device serial must not be empty");
    }
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(
        socket,
        reader,
        `host:transport:${cleanSerial}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
      await this.sendAndExpectOkay(
        socket,
        reader,
        `shell:${command}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
      const maxBytes = opts?.maxBytes ?? DEFAULT_ADB_MAX_TEXT_BYTES;
      const buf = await reader.readUntilEof(maxBytes, deadlineMs, opts?.signal);
      return buf.toString("utf8");
    });
  }

  public async execBinary(
    serial: string,
    command: string,
    opts?: AdbWireRequestOptions,
  ): Promise<Buffer> {
    const cleanSerial = serial.trim();
    if (!cleanSerial) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", "Android device serial must not be empty");
    }
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(
        socket,
        reader,
        `host:transport:${cleanSerial}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
      await this.sendAndExpectOkay(
        socket,
        reader,
        `exec:${command}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
      const maxBytes = opts?.maxBytes ?? DEFAULT_ADB_MAX_BINARY_BYTES;
      return reader.readUntilEof(maxBytes, deadlineMs, opts?.signal);
    });
  }

  public async screencapPng(
    serial: string,
    opts?: AdbWireRequestOptions,
  ): Promise<Buffer> {
    return this.execBinary(serial, "screencap -p", {
      ...opts,
      maxBytes: opts?.maxBytes ?? DEFAULT_ADB_MAX_BINARY_BYTES,
    });
  }

  public async dumpUiXml(
    serial: string,
    opts?: AdbWireRequestOptions,
  ): Promise<string> {
    const totalTimeoutMs = Math.max(200, opts?.timeoutMs ?? this.defaultTimeoutMs);
    const deadlineMs = Date.now() + totalTimeoutMs;

    const extractHierarchyXml = (raw: string): string | null => {
      const startIdx = raw.indexOf("<hierarchy");
      const endIdx = raw.lastIndexOf("</hierarchy>");
      if (startIdx >= 0 && endIdx > startIdx) {
        return raw.slice(startIdx, endIdx + "</hierarchy>".length);
      }
      return null;
    };

    const notIdleRe = /could not get idle state/i;
    const throwNotIdleError = (): never => {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "Android uiautomator dump failed: UI did not reach idle state (active animation/timer on screen); use screenshot + visual grounding or point coordinates",
      );
    };

    const ttyOutput = await this.shell(serial, "uiautomator dump /dev/tty", {
      ...opts,
      timeoutMs: Math.max(200, deadlineMs - Date.now()),
    });
    const ttyXml = extractHierarchyXml(ttyOutput);
    if (ttyXml) {
      return ttyXml;
    }
    // Fail fast on UI-not-idle errors instead of running a second full `uiautomator dump`
    // that doubles the hang (~20s) and exhausts the caller's timeout budget.
    if (notIdleRe.test(ttyOutput)) {
      throwNotIdleError();
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 200) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "Android uiautomator dump timed out before file fallback could run",
      );
    }

    const fallbackOutput = await this.shell(
      serial,
      "out=$(uiautomator dump /data/local/tmp/nous_ui.xml 2>&1) && cat /data/local/tmp/nous_ui.xml && rm -f /data/local/tmp/nous_ui.xml || printf '%s\\n' \"$out\"",
      {
        ...opts,
        timeoutMs: remainingMs,
      },
    );
    const fbXml = extractHierarchyXml(fallbackOutput);
    if (fbXml) {
      return fbXml;
    }
    if (notIdleRe.test(fallbackOutput)) {
      throwNotIdleError();
    }
    return ttyOutput;
  }

  /**
   * Executes a single-shell-invocation overlapped double-tap to stay inside Android's 300ms window.
   */
  public async doubleTap(
    serial: string,
    x: number,
    y: number,
    opts?: AdbWireRequestOptions & { delayMs?: number },
  ): Promise<void> {
    const cmd = buildAdbDoubleTapShellCommand(x, y, opts?.delayMs);
    await this.shell(serial, cmd, opts);
  }

  /**
   * Types ASCII via `input text` or non-ASCII/Unicode via safe clipboard + `KEYCODE_PASTE` /
   * `ADB_INPUT_B64` broadcast fallback.
   */
  public async typeText(
    serial: string,
    text: string,
    opts?: AdbWireRequestOptions & { preferBroadcast?: boolean },
  ): Promise<void> {
    const cmd = buildAdbInputTextShellCommand(text, { preferBroadcast: opts?.preferBroadcast });
    await this.shell(serial, cmd, opts);
  }

  /**
   * Configures an ADB loopback port forward via pure ADB wire protocol (`host-serial:<serial>:forward:`).
   */
  public async forward(
    serial: string,
    localSpec: string,
    remoteSpec: string,
    opts?: AdbWireRequestOptions,
  ): Promise<void> {
    const cleanSerial = serial.trim();
    if (!cleanSerial) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", "Android device serial must not be empty");
    }
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(
        socket,
        reader,
        `host-serial:${cleanSerial}:forward:${localSpec};${remoteSpec}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
      // ADB host-serial forward returns a second OKAY/FAIL from the forwarding engine
      const secondStatus = (await reader.readExact(4, deadlineMs, opts?.signal)).toString("ascii");
      if (secondStatus === "OKAY") return;
      if (secondStatus === "FAIL") {
        const msg = await this.readLengthPrefixedString(reader, deadlineMs, opts?.signal);
        throw mapAdbFailMessageToError(cleanSerial, msg.trim() || "ADB forward failed");
      }
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Unexpected ADB forward status "${secondStatus}"`,
      );
    });
  }

  /**
   * Removes an ADB loopback port forward via pure ADB wire protocol (`host-serial:<serial>:killforward:`).
   */
  public async removeForward(
    serial: string,
    localSpec: string,
    opts?: AdbWireRequestOptions,
  ): Promise<void> {
    const cleanSerial = serial.trim();
    if (!cleanSerial) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", "Android device serial must not be empty");
    }
    return this.withConnection(opts, async (socket, reader, deadlineMs) => {
      await this.sendAndExpectOkay(
        socket,
        reader,
        `host-serial:${cleanSerial}:killforward:${localSpec}`,
        deadlineMs,
        opts?.signal,
        cleanSerial,
      );
    });
  }
}
