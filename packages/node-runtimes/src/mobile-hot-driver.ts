import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLoopbackMobileHost,
  type MobileCuaDeviceInfo,
  type MobileCuaScreenSize,
} from "@nous/protocol";
import { MobileCuaError } from "./mobile-cua-error.js";
import {
  findExecutableOnPath,
  killProcessTree,
  sanitizeSubprocessEnv,
} from "./platform/process-tree.js";

const DEFAULT_HOT_HTTP_TIMEOUT_MS = 10_000;
const MAX_CLI_OUTPUT_BYTES = 8 * 1024 * 1024;
const BLOCKED_OPEN_URL_SCHEMES = new Set([
  "file:",
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "about:",
]);

/**
 * Fail-closed loopback-only URL validator for Mobile CUA hot HTTP drivers
 * (iOS WebDriverAgent / Android UiAutomator2 HTTP).
 * Rejects any remote/non-loopback host, non-http(s) scheme, or embedded credentials (SSRF guard).
 */
export function assertLoopbackMobileDriverUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not be empty",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Invalid mobile CUA hot driver URL: "${trimmed}"`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Unsupported mobile CUA driver protocol "${parsed.protocol}"; only http:// or https:// on loopback is allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not contain embedded credentials",
    );
  }
  if (!isLoopbackMobileHost(parsed.hostname)) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Refusing non-loopback mobile CUA driver URL host "${parsed.hostname}"; only 127.0.0.1, [::1], or localhost are allowed`,
    );
  }
  return parsed;
}

/**
 * Validates URLs passed to `open_url` mobile actions, rejecting dangerous local/script schemes.
 */
export function assertSafeMobileOpenUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "open_url requires a valid single-line URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MobileCuaError("UNSUPPORTED_ACTION", `Invalid URL for open_url: "${trimmed}"`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (BLOCKED_OPEN_URL_SCHEMES.has(proto)) {
    throw new MobileCuaError(
      "UNSUPPORTED_ACTION",
      `Refusing unsafe URL scheme "${proto}" in mobile open_url`,
    );
  }
  return trimmed;
}

export interface LoopbackHttpClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
}

export interface WdaActiveAppInfo {
  bundleId?: string;
  name?: string;
  pid?: number;
}

interface HttpJsonResponse {
  status: number;
  json: Record<string, unknown>;
}

async function fetchLoopbackJson(
  url: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    body?: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
    fetchImpl: typeof fetch;
  },
): Promise<HttpJsonResponse> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(init.signal?.reason);
  if (init.signal) {
    if (init.signal.aborted) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile hot driver request aborted");
    }
    init.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("timeout")), init.timeoutMs);
  timer.unref?.();

  try {
    const res = await init.fetchImpl(url, {
      method: init.method,
      headers: init.body ? { "content-type": "application/json" } : undefined,
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        } else {
          json = { value: parsed };
        }
      } catch {
        json = { value: text };
      }
    }
    return { status: res.status, json };
  } catch (err) {
    if (err instanceof MobileCuaError) throw err;
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Loopback hot driver request failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onAbort);
  }
}

function isWdaInvalidSessionResponse(res: HttpJsonResponse): boolean {
  if (res.status === 404) return true;
  const val = res.json.value;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    const errStr = `${String(rec.error ?? "")} ${String(rec.message ?? "")}`.toLowerCase();
    if (errStr.includes("invalid session") || errStr.includes("session does not exist")) {
      return true;
    }
  }
  return false;
}

/**
 * Loopback-only HTTP client for iOS WebDriverAgent (`ios_wda_http`).
 * Works uniformly across both iOS Simulators and iOS Real Devices (via loopback port forwarding).
 * Reuses a cached WDA session and automatically re-creates it once on 404 / invalid-session errors.
 */
export class WdaHttpClient {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private sessionId: string | null = null;

  constructor(opts: LoopbackHttpClientOptions) {
    const parsed = assertLoopbackMobileDriverUrl(opts.baseUrl);
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.defaultTimeoutMs = Math.max(250, opts.defaultTimeoutMs ?? DEFAULT_HOT_HTTP_TIMEOUT_MS);
  }

  public getCachedSessionId(): string | null {
    return this.sessionId;
  }

  public clearSession(): void {
    this.sessionId = null;
  }

  private async requestRaw(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HttpJsonResponse> {
    return fetchLoopbackJson(`${this.baseUrl}${path}`, {
      method,
      body,
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
      fetchImpl: this.fetchImpl,
    });
  }

  public async status(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{
    ready: boolean;
    osVersion?: string;
    device?: string;
    sessionId?: string;
  }> {
    const res = await this.requestRaw("/status", "GET", undefined, opts);
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `WDA /status returned HTTP ${res.status}`);
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    const osInfo = (val.os as Record<string, unknown> | undefined) ?? {};
    const sid =
      typeof res.json.sessionId === "string" && res.json.sessionId.trim()
        ? res.json.sessionId.trim()
        : typeof val.sessionId === "string" && val.sessionId.trim()
          ? val.sessionId.trim()
          : undefined;
    if (sid && !this.sessionId) {
      this.sessionId = sid;
    }
    return {
      ready: val.ready !== false && val.state !== "error",
      ...(typeof osInfo.version === "string" ? { osVersion: osInfo.version } : {}),
      ...(typeof val.device === "string" ? { device: val.device } : {}),
      ...(sid ? { sessionId: sid } : {}),
    };
  }

  public async ensureSession(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const res = await this.requestRaw("/session", "POST", { capabilities: {} }, opts);
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `WDA POST /session failed with HTTP ${res.status}`,
      );
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    const sid =
      (typeof res.json.sessionId === "string" && res.json.sessionId.trim()) ||
      (typeof val.sessionId === "string" && val.sessionId.trim()) ||
      "";
    if (!sid) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "WDA POST /session returned no sessionId");
    }
    this.sessionId = sid;
    return sid;
  }

  private async withSessionRequest(
    pathSuffix: string,
    method: "GET" | "POST" | "DELETE",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HttpJsonResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sid = await this.ensureSession(opts);
      const res = await this.requestRaw(
        `/session/${encodeURIComponent(sid)}${pathSuffix}`,
        method,
        body,
        opts,
      );
      if (isWdaInvalidSessionResponse(res) && attempt === 0) {
        this.sessionId = null;
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        const val = res.json.value as Record<string, unknown> | undefined;
        const msg =
          typeof val?.message === "string"
            ? val.message
            : `WDA ${method} ${pathSuffix} failed with HTTP ${res.status}`;
        throw new MobileCuaError("DRIVER_UNAVAILABLE", msg);
      }
      return res;
    }
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `WDA session recovery failed for ${pathSuffix}`);
  }

  public async source(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string | unknown> {
    // Prefer session-less /source when available, falling back to /session/:id/source
    const direct = await this.requestRaw("/source", "GET", undefined, opts);
    if (direct.status >= 200 && direct.status < 300 && direct.json.value !== undefined) {
      return direct.json.value;
    }
    const res = await this.withSessionRequest("/source", "GET", undefined, opts);
    return res.json.value;
  }

  public async screenshot(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    const direct = await this.requestRaw("/screenshot", "GET", undefined, opts);
    if (
      direct.status >= 200 &&
      direct.status < 300 &&
      typeof direct.json.value === "string" &&
      direct.json.value.length > 0
    ) {
      return direct.json.value;
    }
    const res = await this.withSessionRequest("/screenshot", "GET", undefined, opts);
    if (typeof res.json.value !== "string" || res.json.value.length === 0) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "WDA /screenshot returned empty image payload");
    }
    return res.json.value;
  }

  public async activeAppInfo(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<WdaActiveAppInfo> {
    const res = await this.requestRaw("/wda/activeAppInfo", "GET", undefined, opts);
    if (res.status < 200 || res.status >= 300) {
      return {};
    }
    const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
    return {
      ...(typeof val.bundleId === "string" && val.bundleId.trim()
        ? { bundleId: val.bundleId.trim() }
        : {}),
      ...(typeof val.name === "string" && val.name.trim() ? { name: val.name.trim() } : {}),
      ...(typeof val.pid === "number" && Number.isInteger(val.pid) ? { pid: val.pid } : {}),
    };
  }

  public async windowSize(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaScreenSize | undefined> {
    try {
      const res = await this.withSessionRequest("/window/size", "GET", undefined, opts);
      const val = (res.json.value as Record<string, unknown> | undefined) ?? {};
      const width = Number(val.width);
      const height = Number(val.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width: Math.round(width), height: Math.round(height) };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  public async tap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/tap/0", "POST", { x, y }, opts);
  }

  public async doubleTap(
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/doubleTap", "POST", { x, y }, opts);
  }

  public async longPress(
    x: number,
    y: number,
    durationMs = 800,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const duration = Math.max(0.1, Math.min(5, durationMs / 1000));
    await this.withSessionRequest("/wda/touchAndHold", "POST", { x, y, duration }, opts);
  }

  public async swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 300,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const duration = Math.max(0.05, Math.min(5, durationMs / 1000));
    await this.withSessionRequest(
      "/wda/dragfromtoforduration",
      "POST",
      { fromX, fromY, toX, toY, duration },
      opts,
    );
  }

  public async typeText(
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/keys", "POST", { value: Array.from(text) }, opts);
  }

  public async pressButton(
    name: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/pressButton", "POST", { name }, opts);
  }

  public async launchApp(
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/apps/launch", "POST", { bundleId }, opts);
  }

  public async terminateApp(
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.withSessionRequest("/wda/apps/terminate", "POST", { bundleId }, opts);
  }

  public async openUrl(
    url: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const safeUrl = assertSafeMobileOpenUrl(url);
    await this.withSessionRequest("/url", "POST", { url: safeUrl }, opts);
  }
}

/**
 * Loopback-only HTTP JSON client for an Android on-device UiAutomator2/Accessibility hot server
 * (`android_hot_http`) forwarded onto loopback (`127.0.0.1` / `[::1]` / `localhost`).
 */
export class AndroidHotHttpClient {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;

  constructor(opts: LoopbackHttpClientOptions) {
    const parsed = assertLoopbackMobileDriverUrl(opts.baseUrl);
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.defaultTimeoutMs = Math.max(250, opts.defaultTimeoutMs ?? DEFAULT_HOT_HTTP_TIMEOUT_MS);
  }

  private async request(
    path: string,
    method: "GET" | "POST",
    body?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const res = await fetchLoopbackJson(`${this.baseUrl}${path}`, {
      method,
      body,
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
      fetchImpl: this.fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Android hot HTTP ${method} ${path} failed with HTTP ${res.status}`,
      );
    }
    return res.json;
  }

  public async status(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{
    ready: boolean;
    screenSize?: MobileCuaScreenSize;
    foregroundApp?: string;
  }> {
    const json = await this.request("/status", "GET", undefined, opts);
    const width = Number((json.screenSize as Record<string, unknown> | undefined)?.width ?? json.width);
    const height = Number(
      (json.screenSize as Record<string, unknown> | undefined)?.height ?? json.height,
    );
    return {
      ready: json.ready !== false && json.ok !== false,
      ...(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
        ? { screenSize: { width: Math.round(width), height: Math.round(height) } }
        : {}),
      ...(typeof json.foregroundApp === "string" && json.foregroundApp.trim()
        ? { foregroundApp: json.foregroundApp.trim() }
        : {}),
    };
  }

  public async hierarchy(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ xml?: string; nodes?: unknown; foregroundApp?: string }> {
    const json = await this.request("/hierarchy", "GET", undefined, opts);
    return {
      ...(typeof json.xml === "string" ? { xml: json.xml } : {}),
      ...(json.nodes !== undefined ? { nodes: json.nodes } : {}),
      ...(typeof json.foregroundApp === "string" ? { foregroundApp: json.foregroundApp } : {}),
    };
  }

  public async screenshot(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ base64: string; mimeType: "image/png" | "image/jpeg" }> {
    const json = await this.request("/screenshot", "GET", undefined, opts);
    const base64 = typeof json.base64 === "string" ? json.base64 : typeof json.value === "string" ? json.value : "";
    if (!base64) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Android hot /screenshot returned empty payload");
    }
    const mimeType = json.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
    return { base64, mimeType };
  }

  public async foreground(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const json = await this.request("/foreground", "GET", undefined, opts);
    const app = json.foregroundApp ?? json.packageName ?? json.appId;
    return typeof app === "string" && app.trim().length > 0 ? app.trim() : undefined;
  }

  public async action(
    payload: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    return this.request("/action", "POST", payload, opts);
  }
}

export interface SafeSubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Builds a sanitized subprocess environment for local mobile CLI tools (`xcrun`, `idb`, `adb`).
 * On macOS (`darwin`), strips stale/nonexistent `SDKROOT` values that can break `xcrun` / `idb`
 * or trigger macOS "Install Command Line Developer Tools" GUI dialogs under LaunchAgent/SSH shells.
 */
export function buildMobileSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: {
    platform?: NodeJS.Platform;
    exists?: (targetPath: string) => boolean;
  } = {},
): NodeJS.ProcessEnv {
  const env = sanitizeSubprocessEnv(baseEnv);
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin" && typeof env.SDKROOT === "string") {
    const sdkRoot = env.SDKROOT.trim();
    const checkExists = opts.exists ?? existsSync;
    if (!sdkRoot || !checkExists(sdkRoot)) {
      delete env.SDKROOT;
    }
  }
  return env;
}

/**
 * Executes a local mobile CLI helper (`xcrun`, `idb`, fallback `adb`) safely with `shell: false`,
 * sanitized environment, bounded output, and cross-platform `killProcessTree` on timeout/abort.
 */
export async function runSafeMobileSubprocess(
  command: string,
  args: readonly string[],
  opts: { timeoutMs?: number; signal?: AbortSignal; maxBytes?: number } = {},
): Promise<SafeSubprocessResult> {
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
  const maxBytes = opts.maxBytes ?? MAX_CLI_OUTPUT_BYTES;
  if (opts.signal?.aborted) {
    throw new MobileCuaError("DRIVER_UNAVAILABLE", `Mobile subprocess "${command}" aborted`);
  }

  return new Promise<SafeSubprocessResult>((resolveRun, rejectRun) => {
    const child = spawn(command, [...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildMobileSubprocessEnv(process.env),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const failWithKill = async (reason: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (child.pid) {
        await killProcessTree(child.pid).catch(() => undefined);
      }
      rejectRun(new MobileCuaError("DRIVER_UNAVAILABLE", reason));
    };

    const onAbort = () => {
      void failWithKill(`Mobile subprocess "${command}" aborted`);
    };

    const timer = setTimeout(() => {
      void failWithKill(`Mobile subprocess "${command}" timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.byteLength <= maxBytes) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes + chunk.byteLength <= 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.byteLength;
      }
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(
        new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Failed to spawn mobile tool "${command}": ${err.message}`,
        ),
      );
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
      });
    });
  });
}

export interface IosCliToolAvailability {
  simctlAvailable: boolean;
  devicectlAvailable: boolean;
  idbAvailable: boolean;
}

export type IosIdbButton = "HOME" | "LOCK" | "SIDE_BUTTON" | "SIRI" | "APPLE_PAY";

/** USB HID Keyboard/Keypad Usage Page (0x07) keycodes accepted by `idb ui key`. */
export const IOS_IDB_HID_KEYCODES: Readonly<Record<string, number>> = Object.freeze({
  enter: 40,
  return: 40,
  escape: 41,
  esc: 41,
  backspace: 42,
  delete: 42,
  tab: 43,
  space: 44,
  forward_delete: 76,
  right: 79,
  left: 80,
  down: 81,
  up: 82,
});

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile action aborted"));
  }
  return new Promise<void>((resolveDelay, rejectDelay) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile action aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * macOS `xcrun simctl` / `xcrun devicectl` / optional `idb` adapter for iOS discovery & zero-install actions.
 * Gracefully reports unavailable on Linux and Windows.
 */
export class IosCliAdapter {
  private readonly platform: NodeJS.Platform;
  private readonly xcrunBin: string | null;
  private readonly idbBin: string | null;
  private readonly runSubprocess: typeof runSafeMobileSubprocess;

  constructor(opts: {
    platform?: NodeJS.Platform;
    xcrunBin?: string | null;
    idbBin?: string | null;
    runSubprocess?: typeof runSafeMobileSubprocess;
  } = {}) {
    this.platform = opts.platform ?? process.platform;
    this.xcrunBin =
      opts.xcrunBin !== undefined
        ? opts.xcrunBin
        : this.platform === "darwin"
          ? findExecutableOnPath("xcrun")
          : null;
    this.idbBin =
      opts.idbBin !== undefined
        ? opts.idbBin
        : this.platform === "darwin"
          ? findExecutableOnPath("idb")
          : null;
    this.runSubprocess = opts.runSubprocess ?? runSafeMobileSubprocess;
  }

  public hasIdb(): boolean {
    return Boolean(this.idbBin);
  }

  public async probeAvailability(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<IosCliToolAvailability> {
    if (this.platform !== "darwin") {
      return { simctlAvailable: false, devicectlAvailable: false, idbAvailable: false };
    }
    const timeoutMs = opts?.timeoutMs ?? 3_000;
    let simctlAvailable = false;
    let devicectlAvailable = false;
    if (this.xcrunBin) {
      const [simRes, devRes] = await Promise.allSettled([
        this.runSubprocess(this.xcrunBin, ["simctl", "help"], {
          timeoutMs,
          signal: opts?.signal,
        }),
        this.runSubprocess(this.xcrunBin, ["devicectl", "--version"], {
          timeoutMs,
          signal: opts?.signal,
        }),
      ]);
      simctlAvailable = simRes.status === "fulfilled" && simRes.value.exitCode === 0;
      devicectlAvailable = devRes.status === "fulfilled" && devRes.value.exitCode === 0;
    }
    return {
      simctlAvailable,
      devicectlAvailable,
      idbAvailable: Boolean(this.idbBin),
    };
  }

  public async listSimulators(opts?: {
    includeOffline?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    if (this.platform !== "darwin" || !this.xcrunBin) return [];
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "list", "devices", "-j"],
      { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) return [];
    let parsed: { devices?: Record<string, Array<Record<string, unknown>>> };
    try {
      parsed = JSON.parse(res.stdout) as { devices?: Record<string, Array<Record<string, unknown>>> };
    } catch {
      return [];
    }
    const out: MobileCuaDeviceInfo[] = [];
    for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      const osMatch = /iOS[-.](\d+)[-.](\d+)/i.exec(runtimeKey);
      const osVersion = osMatch ? `${osMatch[1]}.${osMatch[2]}` : undefined;
      for (const item of list) {
        const udid = typeof item.udid === "string" ? item.udid.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : udid;
        const rawState = typeof item.state === "string" ? item.state.toLowerCase() : "unknown";
        const isBooted = rawState === "booted";
        if (!isBooted && !opts?.includeOffline) continue;
        if (!udid) continue;
        out.push({
          deviceId: udid,
          name,
          platform: "ios",
          kind: "simulator",
          state: isBooted ? "booted" : "offline",
          ...(osVersion ? { osVersion } : {}),
          driver: "ios_simctl",
        });
      }
    }
    return out;
  }

  public async listDevicectlDevices(opts?: {
    includeOffline?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    if (this.platform !== "darwin" || !this.xcrunBin) return [];
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-devicectl-")));
    const jsonPath = join(workDir, "devices.json");
    try {
      const res = await this.runSubprocess(
        this.xcrunBin,
        ["devicectl", "list", "devices", "--json-output", jsonPath],
        { timeoutMs: opts?.timeoutMs ?? 8_000, signal: opts?.signal },
      );
      if (res.exitCode !== 0) return [];
      const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        result?: { devices?: Array<Record<string, unknown>> };
      };
      const out: MobileCuaDeviceInfo[] = [];
      for (const dev of raw.result?.devices ?? []) {
        const hw = (dev.hardwareProperties as Record<string, unknown> | undefined) ?? {};
        const dp = (dev.deviceProperties as Record<string, unknown> | undefined) ?? {};
        const cp = (dev.connectionProperties as Record<string, unknown> | undefined) ?? {};
        // Xcode 26/27 `devicectl list devices` returns both physical devices
        // (`hardwareProperties.reality === "physical"`) and simulators (`"simulated"`).
        // Simulators are owned exclusively by `listSimulators` (`kind: "simulator"`, `driver: "ios_simctl"`).
        const reality = String(hw.reality ?? dev.reality ?? "").trim().toLowerCase();
        if (reality === "simulated") continue;
        // Skip non-iOS/iPadOS entries (e.g. macOS, watchOS, tvOS, visionOS) when platform is reported.
        const rawPlatform = String(hw.platform ?? dp.platform ?? "").trim().toLowerCase();
        if (rawPlatform && rawPlatform !== "ios" && rawPlatform !== "ipados") continue;
        const udid =
          (typeof hw.udid === "string" && hw.udid.trim()) ||
          (typeof dev.identifier === "string" && dev.identifier.trim()) ||
          "";
        if (!udid) continue;
        const transport = String(cp.tunnelState ?? cp.pairingState ?? "").toLowerCase();
        const isOnline = transport === "connected" || transport === "paired";
        if (!isOnline && !opts?.includeOffline) continue;
        out.push({
          deviceId: udid,
          name: typeof dp.name === "string" && dp.name.trim() ? dp.name.trim() : udid,
          platform: "ios",
          kind: "real",
          state: isOnline ? "online" : "offline",
          ...(typeof dp.osVersionNumber === "string" ? { osVersion: dp.osVersionNumber } : {}),
          ...(typeof hw.marketingName === "string" ? { model: hw.marketingName } : {}),
          driver: "ios_devicectl",
        });
      }
      return out;
    } catch {
      return [];
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  public async simctlScreenshotPng(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Buffer> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-simctl-shot-")));
    const pngPath = join(workDir, "screen.png");
    try {
      const res = await this.runSubprocess(
        this.xcrunBin,
        ["simctl", "io", udid, "screenshot", "--type=png", pngPath],
        { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
      );
      if (res.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `simctl screenshot failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
        );
      }
      return readFileSync(pngPath);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  public async simctlLaunchApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "launch", udid, bundleId],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl launch failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async simctlTerminateApp(
    udid: string,
    bundleId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "terminate", udid, bundleId],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl terminate failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async simctlOpenUrl(
    udid: string,
    url: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.xcrunBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "xcrun simctl is unavailable on this host");
    }
    const safeUrl = assertSafeMobileOpenUrl(url);
    const res = await this.runSubprocess(
      this.xcrunBin,
      ["simctl", "openurl", udid, safeUrl],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `simctl openurl failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbDescribeAll(
    udid: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "describe-all", "--udid", udid, "--json"],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb describe-all failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
    return JSON.parse(res.stdout);
  }

  public async idbTap(
    udid: string,
    x: number,
    y: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const args: string[] = ["ui", "tap", "--udid", udid];
    if (
      typeof opts?.durationSec === "number" &&
      Number.isFinite(opts.durationSec) &&
      opts.durationSec > 0
    ) {
      args.push("--duration", String(Number(opts.durationSec.toFixed(3))));
    }
    args.push(String(rx), String(ry));
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb tap failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbDoubleTap(
    udid: string,
    x: number,
    y: number,
    opts?: { delayMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    await this.idbTap(udid, x, y, opts);
    await abortableDelay(Math.max(0, opts?.delayMs ?? 60), opts?.signal);
    await this.idbTap(udid, x, y, opts);
  }

  public async idbSwipe(
    udid: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts?: { durationSec?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const rx1 = Math.max(0, Math.round(x1));
    const ry1 = Math.max(0, Math.round(y1));
    const rx2 = Math.max(0, Math.round(x2));
    const ry2 = Math.max(0, Math.round(y2));
    const args: string[] = ["ui", "swipe", "--udid", udid];
    if (
      typeof opts?.durationSec === "number" &&
      Number.isFinite(opts.durationSec) &&
      opts.durationSec > 0
    ) {
      args.push("--duration", String(Number(opts.durationSec.toFixed(3))));
    }
    args.push(String(rx1), String(ry1), String(rx2), String(ry2));
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb swipe failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbTypeText(
    udid: string,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const args = text.startsWith("-")
      ? ["ui", "text", "--udid", udid, "--", text]
      : ["ui", "text", "--udid", udid, text];
    const res = await this.runSubprocess(this.idbBin, args, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb text failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbPressButton(
    udid: string,
    button: IosIdbButton,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "button", "--udid", udid, button],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb button failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }

  public async idbPressKey(
    udid: string,
    keycode: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.idbBin) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "idb is unavailable on this host");
    }
    if (!Number.isInteger(keycode) || keycode <= 0) {
      throw new MobileCuaError(
        "UNSUPPORTED_ACTION",
        `Invalid HID keycode for idb ui key: ${String(keycode)}`,
      );
    }
    const res = await this.runSubprocess(
      this.idbBin,
      ["ui", "key", "--udid", udid, String(keycode)],
      { timeoutMs: opts?.timeoutMs ?? 10_000, signal: opts?.signal },
    );
    if (res.exitCode !== 0) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `idb key failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      );
    }
  }
}
