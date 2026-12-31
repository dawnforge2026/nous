import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { MobileCuaError } from "../mobile-cua-error.js";
import { killProcessTree } from "../platform/process-tree.js";
import {
  allocateLoopbackEphemeralPort,
  assertLoopbackDriverHost,
  buildSanitizedMobileDriverEnv,
  delayAbortable,
  terminateChildProcessSafely,
} from "./shared.js";

export const DEFAULT_HARMONY_UITEST_DAEMON_PORT = 8012;
export const DEFAULT_HARMONY_AGENT_REMOTE_PATH = "/data/local/tmp/agent.so";
export const HARMONY_HYPIUM_HELPER_MODULE = "com.ohos.devicetest.hypiumApiHelper";
export const DEFAULT_HARMONY_DAEMON_IDLE_TTL_MS = 60_000;
export const DEFAULT_HARMONY_DAEMON_REQUEST_TIMEOUT_MS = 8_000;
export const DEFAULT_HARMONY_DAEMON_CONNECT_TIMEOUT_MS = 5_000;
const MAX_DAEMON_RX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Extracts complete top-level JSON object messages from a streaming UTF-8 TCP buffer.
 * Supports both newline-delimited responses (e.g. mock servers) AND non-newline-delimited
 * raw JSON objects emitted by real HarmonyOS `uitest_agent` (`{"result":...}` / `{"exception":...}`).
 */
export function extractJsonObjectMessages(buffer: string): {
  messages: string[];
  remainder: string;
} {
  const messages: string[] = [];
  let pos = 0;
  const len = buffer.length;

  while (pos < len) {
    // Skip leading whitespace / CR / LF
    while (pos < len && (buffer[pos] === " " || buffer[pos] === "\t" || buffer[pos] === "\r" || buffer[pos] === "\n")) {
      pos += 1;
    }
    if (pos >= len) {
      return { messages, remainder: "" };
    }

    // If stream starts with unexpected non-'{' data, skip to next '{' or newline
    if (buffer[pos] !== "{") {
      const nextBrace = buffer.indexOf("{", pos);
      const nextNl = buffer.indexOf("\n", pos);
      if (nextNl >= 0 && (nextBrace < 0 || nextNl < nextBrace)) {
        pos = nextNl + 1;
        continue;
      }
      if (nextBrace >= 0) {
        pos = nextBrace;
      } else {
        return { messages, remainder: "" };
      }
    }

    const start = pos;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;

    for (let i = start; i < len; i += 1) {
      const ch = buffer[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            closedAt = i;
            break;
          }
        }
      }
    }

    if (closedAt < 0) {
      return { messages, remainder: buffer.slice(start) };
    }

    messages.push(buffer.slice(start, closedAt + 1));
    pos = closedAt + 1;
  }

  return { messages, remainder: "" };
}

export interface HarmonyDaemonSubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function parseRemoteSha256Digest(stdout: string): string | null {
  const match = stdout.trim().match(/^([0-9a-fA-F]{64})(?:\s|$)/);
  return match ? match[1]!.toLowerCase() : null;
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a locally configured HarmonyOS `uitest` agent library (`agent.so`) from explicit
 * options or `NOUS_HARMONY_AGENT_SO_PATH`.
 *
 * OSS boundary: Nous NEVER bundles proprietary vendor binaries; when unset or absent, HarmonyOS
 * drivers fall back transparently to standard `hdc shell uitest uiInput`.
 */
export function resolveHarmonyAgentSoPath(opts: {
  agentSoPath?: string | null;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
} = {}): string | null {
  const raw =
    opts.agentSoPath !== undefined
      ? opts.agentSoPath
      : (opts.env ?? process.env).NOUS_HARMONY_AGENT_SO_PATH ?? null;
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const check = opts.fileExists ?? isExistingRegularFile;
  return check(trimmed) ? trimmed : null;
}

/**
 * Parses `ps -ef` / `ps -A` output from a HarmonyOS device to extract PIDs of stale
 * `uitest start-daemon` processes (preventing `uitest-api does not allow calling concurrently`
 * lockouts). Safely ignores header rows and `grep`/`ps` commands.
 */
export function parseStaleHarmonyUitestPids(psOutput: string): number[] {
  const pids = new Set<number>();
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (!lower.includes("uitest")) continue;
    if (lower.includes("grep") || lower.includes("ps -ef") || lower.includes("ps -a")) continue;
    // Match `uitest start-daemon` or standalone `/system/bin/uitest` / `uitest` daemon processes
    if (!/\buitest\b/.test(lower)) continue;
    if (
      !lower.includes("start-daemon") &&
      !lower.includes("daemon") &&
      !/\buitest\s*$/.test(lower)
    ) {
      continue;
    }

    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    // `ps -ef`: USER PID PPID ... CMD ; `ps -A`: PID TTY TIME CMD
    const candidate = /^\d+$/.test(cols[0]!) ? cols[0]! : cols[1]!;
    if (!/^\d+$/.test(candidate)) continue;
    const pid = Number.parseInt(candidate, 10);
    if (Number.isInteger(pid) && pid > 1) {
      pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * Kills any stale `uitest start-daemon` processes on a HarmonyOS device via `hdc shell ps -ef` +
 * `hdc shell kill -9 <pids>`, avoiding `uitest-api does not allow calling concurrently` errors.
 */
export async function reapStaleHarmonyUitestProcesses(
  connectKey: string,
  opts: {
    hdcBin: string;
    runSubprocess: (
      command: string,
      args: readonly string[],
      subOpts?: { timeoutMs?: number; signal?: AbortSignal },
    ) => Promise<HarmonyDaemonSubprocessResult>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ killedPids: number[] }> {
  const cleanKey = connectKey.trim();
  if (!cleanKey || /[\0\r\n]/.test(cleanKey)) {
    throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid HarmonyOS connectKey "${connectKey}"`);
  }
  const timeoutMs = opts.timeoutMs ?? 4_000;
  const psRes = await opts
    .runSubprocess(opts.hdcBin, ["-t", cleanKey, "shell", "ps", "-ef"], {
      timeoutMs,
      signal: opts.signal,
    })
    .catch(() => null);

  let stdout = psRes && psRes.exitCode === 0 ? psRes.stdout : "";
  if (!stdout.trim()) {
    const psARes = await opts
      .runSubprocess(opts.hdcBin, ["-t", cleanKey, "shell", "ps", "-A"], {
        timeoutMs,
        signal: opts.signal,
      })
      .catch(() => null);
    stdout = psARes && psARes.exitCode === 0 ? psARes.stdout : "";
  }

  const pids = parseStaleHarmonyUitestPids(stdout);
  if (pids.length === 0) {
    return { killedPids: [] };
  }

  await opts
    .runSubprocess(
      opts.hdcBin,
      ["-t", cleanKey, "shell", "kill", "-9", ...pids.map((p) => String(p))],
      { timeoutMs, signal: opts.signal },
    )
    .catch(() => undefined);

  return { killedPids: pids };
}

export interface HarmonyUitestDaemonClientOptions {
  hdcBin?: string | null;
  /** Local path to user-configured `agent.so` (or `NOUS_HARMONY_AGENT_SO_PATH`). */
  agentSoPath?: string | null;
  /** Optional expected SHA-256 hex digest of `agent.so` (or `NOUS_HARMONY_AGENT_SO_SHA256`). */
  expectedAgentSha256?: string;
  /** Loopback host for the forwarded `:8012` TCP socket (default `"127.0.0.1"`). */
  host?: string;
  /** Optional fixed local forwarded TCP port (omitted / `0` allocates a free loopback port). */
  localPort?: number;
  /** Remote device daemon port (default `8012`). */
  remotePort?: number;
  /** Idle TTL (ms) before automatically closing the daemon connection (default 60_000 ms). */
  idleTtlMs?: number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
  readFileBuffer?: (filePath: string) => Buffer;
  runSubprocess?: (
    command: string,
    args: readonly string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<HarmonyDaemonSubprocessResult>;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  killTree?: (pid: number, graceMs?: number) => Promise<void>;
}

interface PendingRpcRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface ActiveDaemonSession {
  connectKey: string;
  socket: Socket;
  driverRef: string;
  localPort: number;
  fportManaged: boolean;
  daemonChild: ChildProcess | null;
  decoder: StringDecoder;
  rxBuffer: string;
  nextRpcId: number;
  pending: Map<string, PendingRpcRequest>;
  rpcChain: Promise<void>;
  idleTimer: NodeJS.Timeout | null;
}

type HarmonyDaemonRpcEnvelope =
  | {
      module: typeof HARMONY_HYPIUM_HELPER_MODULE;
      method: "callHypiumApi";
      params: {
        api: string;
        this: string | null;
        args: unknown[];
        message_type: "hypium";
      };
      request_id: string;
    }
  | {
      module: typeof HARMONY_HYPIUM_HELPER_MODULE;
      method: "Captures";
      params: {
        api: string;
        args: unknown[];
      };
      request_id: string;
    };

function formatDaemonRpcError(rawErr: unknown): string {
  if (typeof rawErr === "string" && rawErr.trim().length > 0) {
    return rawErr.trim();
  }
  if (rawErr && typeof rawErr === "object" && !Array.isArray(rawErr)) {
    const errObj = rawErr as Record<string, unknown>;
    if (typeof errObj.message === "string" && errObj.message.trim().length > 0) {
      return errObj.message.trim();
    }
    if (typeof errObj.msg === "string" && errObj.msg.trim().length > 0) {
      return errObj.msg.trim();
    }
    try {
      return JSON.stringify(rawErr);
    } catch {
      return "HarmonyOS uitest daemon RPC error";
    }
  }
  return "HarmonyOS uitest daemon RPC error";
}

function extractDriverRef(result: unknown): string | null {
  if (typeof result === "string" && result.trim().length > 0) {
    return result.trim();
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    const candidate = rec.driver ?? rec.ref ?? rec.objectRef ?? rec.this;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Pure-Node loopback TCP JSON-RPC client for HarmonyOS persistent `uitest start-daemon singleness`
 * (`:8012`, forwarded via `hdc -t <key> fport tcp:<localPort> tcp:8012`).
 *
 * Enabled ONLY when a local `NOUS_HARMONY_AGENT_SO_PATH` (or `agentSoPath`) file exists.
 * Verifies SHA-256 hash, pushes `agent.so` to `/data/local/tmp/agent.so`, reaps stale `uitest` PIDs,
 * performs `Driver.create` -> `Driver#0` handshake, and executes sub-50ms touch/swipe/text/key RPCs.
 */
export class HarmonyUitestDaemonClient {
  public readonly host: string;
  public readonly remotePort: number;
  private readonly hdcBin: string | null;
  private readonly agentSoPath: string | null;
  private readonly expectedAgentSha256?: string;
  private readonly configuredLocalPort?: number;
  private readonly idleTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly readFileBuffer: (filePath: string) => Buffer;
  private readonly runSubprocess?: HarmonyUitestDaemonClientOptions["runSubprocess"];
  private readonly hasCustomSpawnProcess: boolean;
  private readonly spawnProcess: NonNullable<HarmonyUitestDaemonClientOptions["spawnProcess"]>;
  private readonly killTree: (pid: number, graceMs?: number) => Promise<void>;

  private readonly sessions = new Map<string, ActiveDaemonSession>();
  private readonly connecting = new Map<string, Promise<ActiveDaemonSession>>();
  private readonly pushedAgentHashByKey = new Map<string, string>();

  constructor(opts: HarmonyUitestDaemonClientOptions = {}) {
    this.host = assertLoopbackDriverHost(opts.host ?? "127.0.0.1");
    const remotePort = opts.remotePort ?? DEFAULT_HARMONY_UITEST_DAEMON_PORT;
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid HarmonyOS daemon remotePort: ${remotePort}`);
    }
    this.remotePort = remotePort;
    if (opts.localPort !== undefined && opts.localPort !== 0) {
      if (!Number.isInteger(opts.localPort) || opts.localPort < 1 || opts.localPort > 65535) {
        throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid HarmonyOS daemon localPort: ${opts.localPort}`);
      }
      this.configuredLocalPort = opts.localPort;
    }
    this.hdcBin = opts.hdcBin ?? null;
    this.platform = opts.platform ?? process.platform;
    this.agentSoPath = resolveHarmonyAgentSoPath({
      agentSoPath: opts.agentSoPath,
      env: opts.env,
      fileExists: opts.fileExists,
    });
    const rawSha = opts.expectedAgentSha256 ?? (opts.env ?? process.env).NOUS_HARMONY_AGENT_SO_SHA256;
    this.expectedAgentSha256 = rawSha?.trim() ? rawSha.trim().toLowerCase() : undefined;
    this.idleTtlMs = Math.max(50, opts.idleTtlMs ?? DEFAULT_HARMONY_DAEMON_IDLE_TTL_MS);
    this.requestTimeoutMs = Math.max(
      200,
      opts.requestTimeoutMs ?? DEFAULT_HARMONY_DAEMON_REQUEST_TIMEOUT_MS,
    );
    this.connectTimeoutMs = Math.max(
      200,
      opts.connectTimeoutMs ?? DEFAULT_HARMONY_DAEMON_CONNECT_TIMEOUT_MS,
    );
    this.readFileBuffer = opts.readFileBuffer ?? ((p) => readFileSync(p));
    this.runSubprocess = opts.runSubprocess;
    this.killTree = opts.killTree ?? killProcessTree;
    this.hasCustomSpawnProcess = opts.spawnProcess !== undefined;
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

  public isEnabled(): boolean {
    return Boolean(this.agentSoPath);
  }

  public getAgentSoPath(): string | null {
    return this.agentSoPath;
  }

  public isConnected(connectKey: string): boolean {
    const sess = this.sessions.get(connectKey.trim());
    return Boolean(sess && !sess.socket.destroyed);
  }

  public getDriverRef(connectKey: string): string | null {
    return this.sessions.get(connectKey.trim())?.driverRef ?? null;
  }

  private verifyAgentSoHash(): string {
    if (!this.agentSoPath) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "HarmonyOS uitest daemon disabled: NOUS_HARMONY_AGENT_SO_PATH is not configured",
      );
    }
    const content = this.readFileBuffer(this.agentSoPath);
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (this.expectedAgentSha256 && sha256.toLowerCase() !== this.expectedAgentSha256) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `HarmonyOS agent.so SHA-256 mismatch (expected ${this.expectedAgentSha256}, got ${sha256})`,
      );
    }
    return sha256;
  }

  private resetIdleTimer(session: ActiveDaemonSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      void this.disconnect(session.connectKey);
    }, this.idleTtlMs);
    session.idleTimer.unref?.();
  }

  private rejectAllPending(session: ActiveDaemonSession, err: Error): void {
    for (const [id, req] of [...session.pending.entries()]) {
      session.pending.delete(id);
      req.cleanup();
      req.reject(err);
    }
  }

  private handleSessionData(session: ActiveDaemonSession, chunk: Buffer): void {
    session.rxBuffer += session.decoder.write(chunk);
    if (session.rxBuffer.length > MAX_DAEMON_RX_BUFFER_BYTES) {
      session.rxBuffer = "";
      void this.disconnect(session.connectKey);
      return;
    }
    const { messages, remainder } = extractJsonObjectMessages(session.rxBuffer);
    session.rxBuffer = remainder;
    for (const msg of messages) {
      this.handleResponseMessage(session, msg);
    }
  }

  private handleResponseMessage(session: ActiveDaemonSession, message: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(message) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    const rawId = parsed.id ?? parsed.request_id;
    let matchedKey: string | undefined;
    if (rawId !== undefined && rawId !== null && String(rawId).trim().length > 0) {
      const candidateKey = String(rawId).trim();
      if (session.pending.has(candidateKey)) {
        matchedKey = candidateKey;
      } else {
        return;
      }
    } else {
      // Real HarmonyOS `uitest_agent` replies without echoing `id`/`request_id`: match FIFO head
      const head = session.pending.keys().next();
      if (head.done) return;
      matchedKey = head.value;
    }

    const req = session.pending.get(matchedKey);
    if (!req) return;
    session.pending.delete(matchedKey);
    req.cleanup();

    const rawErr =
      parsed.exception !== undefined && parsed.exception !== null
        ? parsed.exception
        : parsed.error !== undefined && parsed.error !== null
          ? parsed.error
          : undefined;
    if (rawErr !== undefined) {
      req.reject(new MobileCuaError("DRIVER_UNAVAILABLE", formatDaemonRpcError(rawErr)));
      return;
    }
    req.resolve(parsed.result ?? parsed.value ?? null);
  }

  private sendEnvelopeOnSession(
    session: ActiveDaemonSession,
    label: string,
    buildEnvelope: (requestId: string) => HarmonyDaemonRpcEnvelope,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (opts?.signal?.aborted) {
      return Promise.reject(
        new MobileCuaError("DRIVER_UNAVAILABLE", `HarmonyOS daemon ${label} aborted`),
      );
    }

    // Serialize RPCs per socket session so FIFO response matching is deterministic when
    // real `uitest_agent` omits `id`/`request_id`.
    const runSingle = (): Promise<unknown> => {
      if (opts?.signal?.aborted) {
        return Promise.reject(
          new MobileCuaError("DRIVER_UNAVAILABLE", `HarmonyOS daemon ${label} aborted`),
        );
      }
      if (session.socket.destroyed) {
        return Promise.reject(
          new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS uitest daemon socket is closed"),
        );
      }

      this.resetIdleTimer(session);
      const idStr = String(session.nextRpcId++);
      const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.requestTimeoutMs);
      const wire = `${JSON.stringify(buildEnvelope(idStr))}\n`;

      return new Promise<unknown>((resolveReq, rejectReq) => {
        const cleanup = () => {
          clearTimeout(timer);
          opts?.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (!session.pending.delete(idStr)) return;
          cleanup();
          rejectReq(new MobileCuaError("DRIVER_UNAVAILABLE", `HarmonyOS daemon ${label} aborted`));
        };
        const timer = setTimeout(() => {
          if (!session.pending.delete(idStr)) return;
          cleanup();
          rejectReq(
            new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `HarmonyOS daemon ${label} timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();

        session.pending.set(idStr, { resolve: resolveReq, reject: rejectReq, cleanup });
        opts?.signal?.addEventListener("abort", onAbort, { once: true });

        session.socket.write(wire, "utf8", (err) => {
          if (err && session.pending.delete(idStr)) {
            cleanup();
            rejectReq(
              new MobileCuaError(
                "DRIVER_UNAVAILABLE",
                `Failed writing to HarmonyOS daemon socket: ${err.message}`,
              ),
            );
          }
        });
      });
    };

    const next = session.rpcChain.then(runSingle, runSingle);
    session.rpcChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private sendHypiumApiOnSession(
    session: ActiveDaemonSession,
    api: string,
    params: { this: string | null; args: unknown[] },
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    return this.sendEnvelopeOnSession(
      session,
      api,
      (requestId) => ({
        module: HARMONY_HYPIUM_HELPER_MODULE,
        method: "callHypiumApi",
        params: {
          api,
          this: params.this,
          args: params.args,
          message_type: "hypium",
        },
        request_id: requestId,
      }),
      opts,
    );
  }

  private sendCapturesOnSession(
    session: ActiveDaemonSession,
    api: string,
    args: unknown[],
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    return this.sendEnvelopeOnSession(
      session,
      `Captures.${api}`,
      (requestId) => ({
        module: HARMONY_HYPIUM_HELPER_MODULE,
        method: "Captures",
        params: {
          api,
          args,
        },
        request_id: requestId,
      }),
      opts,
    );
  }

  private async openLoopbackTcpSocket(
    port: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Socket> {
    const timeoutMs = Math.max(150, opts?.timeoutMs ?? this.connectTimeoutMs);
    const deadline = Date.now() + timeoutMs;
    let lastErr: Error | null = null;

    while (Date.now() < deadline) {
      if (opts?.signal?.aborted) {
        throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted");
      }
      try {
        return await new Promise<Socket>((resolveSock, rejectSock) => {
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
            rejectSock(new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted"));
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            s.destroy();
            rejectSock(new Error(`Timed out connecting to HarmonyOS daemon ${this.host}:${port}`));
          }, remaining);
          timer.unref?.();
          s.once("connect", onConnect);
          s.once("error", onError);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      } catch (err) {
        if (err instanceof MobileCuaError) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (Date.now() + 50 >= deadline) break;
        await delayAbortable(50, opts?.signal);
      }
    }

    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Failed connecting to HarmonyOS daemon on ${this.host}:${port}: ${lastErr?.message ?? "timeout"}`,
    );
  }

  private async registerSocketAndHandshake(
    connectKey: string,
    socket: Socket,
    localPort: number,
    fportManaged: boolean,
    daemonChild: ChildProcess | null,
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      suppressChildTeardownOnFailure?: boolean;
    },
  ): Promise<ActiveDaemonSession> {
    const session: ActiveDaemonSession = {
      connectKey,
      socket,
      driverRef: "",
      localPort,
      fportManaged,
      daemonChild,
      decoder: new StringDecoder("utf8"),
      rxBuffer: "",
      nextRpcId: 1,
      pending: new Map(),
      rpcChain: Promise.resolve(),
      idleTimer: null,
    };

    socket.on("data", (chunk: Buffer) => this.handleSessionData(session, chunk));
    const onSocketClosed = (reason: string) => {
      if (this.sessions.get(connectKey) === session) {
        this.sessions.delete(connectKey);
      }
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = null;
      }
      this.rejectAllPending(session, new MobileCuaError("DRIVER_UNAVAILABLE", reason));
    };
    socket.once("error", (err) => onSocketClosed(`HarmonyOS daemon socket error: ${err.message}`));
    socket.once("close", () => onSocketClosed("HarmonyOS daemon socket closed"));

    try {
      const createRes = await this.sendHypiumApiOnSession(
        session,
        "Driver.create",
        { this: null, args: [] },
        opts,
      );
      const driverRef = extractDriverRef(createRes);
      if (!driverRef) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          "HarmonyOS uitest daemon Driver.create returned no driver reference",
        );
      }
      session.driverRef = driverRef;
      this.sessions.set(connectKey, session);
      this.resetIdleTimer(session);
      return session;
    } catch (err) {
      socket.destroy();
      if (daemonChild && !opts?.suppressChildTeardownOnFailure) {
        await terminateChildProcessSafely(daemonChild, { killTree: this.killTree });
      }
      throw err;
    }
  }

  /**
   * Connects directly to an already-forwarded loopback TCP port (enforcing loopback-only host)
   * and executes the `Driver.create` -> `Driver#0` JSON-RPC handshake.
   */
  public async connectToLoopbackPort(
    connectKey: string,
    port: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string> {
    const cleanKey = connectKey.trim();
    if (!cleanKey || /[\0\r\n]/.test(cleanKey)) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid HarmonyOS connectKey "${connectKey}"`);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", `Invalid HarmonyOS daemon port: ${port}`);
    }
    const existing = this.sessions.get(cleanKey);
    if (existing && !existing.socket.destroyed) {
      this.resetIdleTimer(existing);
      return existing.driverRef;
    }
    const socket = await this.openLoopbackTcpSocket(port, opts);
    const session = await this.registerSocketAndHandshake(
      cleanKey,
      socket,
      port,
      false,
      null,
      opts,
    );
    return session.driverRef;
  }

  /**
   * Full managed connection flow:
   * 1. Verifies local `agent.so` exists + SHA-256 digest;
   * 2. Reaps stale `uitest` daemon PIDs;
   * 3. Pushes `agent.so` to `/data/local/tmp/agent.so` (cached per connectKey + hash);
   * 4. Spawns `hdc -t <key> shell uitest start-daemon singleness`;
   * 5. Sets up loopback `hdc -t <key> fport tcp:<localPort> tcp:8012`;
   * 6. Connects pure-Node TCP socket and executes `Driver.create` -> `Driver#0`.
   */
  public async connect(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string> {
    const cleanKey = connectKey.trim();
    if (!cleanKey || /[\0\r\n]/.test(cleanKey)) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid HarmonyOS connectKey "${connectKey}"`);
    }
    const existing = this.sessions.get(cleanKey);
    if (existing && !existing.socket.destroyed) {
      this.resetIdleTimer(existing);
      return existing.driverRef;
    }
    const inflight = this.connecting.get(cleanKey);
    if (inflight) {
      const sess = await inflight;
      return sess.driverRef;
    }

    const doConnect = async (): Promise<ActiveDaemonSession> => {
      const sha256 = this.verifyAgentSoHash();
      if (!this.hdcBin || !this.runSubprocess) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          "HarmonyOS hdc binary is unavailable for uitest daemon startup",
        );
      }

      const timeoutMs = opts?.timeoutMs ?? this.connectTimeoutMs;

      // 1. Clean up stale `uitest start-daemon` processes to prevent concurrent lockouts
      await reapStaleHarmonyUitestProcesses(cleanKey, {
        hdcBin: this.hdcBin,
        runSubprocess: this.runSubprocess,
        timeoutMs: Math.min(timeoutMs, 4_000),
        signal: opts?.signal,
      });

      // 2. Ensure `/data/local/tmp/agent.so` matches the local SHA-256 and is executable (`chmod +x`).
      //    On real HarmonyOS devices, overwriting an already-executable `/data/local/tmp/agent.so`
      //    via `hdc file send` fails with EPERM ("operation not permitted") after node restarts.
      //    Check the remote digest first (skipping re-upload when unchanged) and otherwise remove
      //    the remote file before `hdc file send`. Pass `sha256sum ...` and `rm -f ...` as single
      //    shell arguments so host `hdc` does not interpret `-f` as its own CLI flag.
      if (this.pushedAgentHashByKey.get(cleanKey) !== sha256) {
        let needsPush = true;
        const shaRes = await this.runSubprocess(
          this.hdcBin,
          ["-t", cleanKey, "shell", `sha256sum ${DEFAULT_HARMONY_AGENT_REMOTE_PATH}`],
          { timeoutMs: Math.min(timeoutMs, 4_000), signal: opts?.signal },
        ).catch(() => null);
        if (opts?.signal?.aborted) {
          throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted");
        }

        const remoteSha =
          shaRes &&
          shaRes.exitCode === 0 &&
          !/\[Fail\]/i.test(`${shaRes.stdout}\n${shaRes.stderr}`)
            ? parseRemoteSha256Digest(shaRes.stdout)
            : null;

        if (remoteSha && remoteSha === sha256.toLowerCase()) {
          const chmodRes = await this.runSubprocess(
            this.hdcBin,
            ["-t", cleanKey, "shell", "chmod", "+x", DEFAULT_HARMONY_AGENT_REMOTE_PATH],
            { timeoutMs: Math.max(timeoutMs, 5_000), signal: opts?.signal },
          ).catch(() => null);
          if (opts?.signal?.aborted) {
            throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted");
          }
          if (
            chmodRes &&
            chmodRes.exitCode === 0 &&
            !/\[Fail\]/i.test(`${chmodRes.stdout}\n${chmodRes.stderr}`)
          ) {
            needsPush = false;
          }
        }

        if (needsPush) {
          await this.runSubprocess(
            this.hdcBin,
            ["-t", cleanKey, "shell", `rm -f ${DEFAULT_HARMONY_AGENT_REMOTE_PATH}`],
            { timeoutMs: Math.min(timeoutMs, 4_000), signal: opts?.signal },
          ).catch(() => undefined);
          if (opts?.signal?.aborted) {
            throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted");
          }

          const pushRes = await this.runSubprocess(
            this.hdcBin,
            ["-t", cleanKey, "file", "send", this.agentSoPath!, DEFAULT_HARMONY_AGENT_REMOTE_PATH],
            { timeoutMs: Math.max(timeoutMs, 10_000), signal: opts?.signal },
          );
          if (pushRes.exitCode !== 0 || /\[Fail\]/i.test(`${pushRes.stdout}\n${pushRes.stderr}`)) {
            throw new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `hdc file send agent.so failed: ${pushRes.stderr.trim() || pushRes.stdout.trim() || `exit ${pushRes.exitCode}`}`,
            );
          }

          const chmodRes = await this.runSubprocess(
            this.hdcBin,
            ["-t", cleanKey, "shell", "chmod", "+x", DEFAULT_HARMONY_AGENT_REMOTE_PATH],
            { timeoutMs: Math.max(timeoutMs, 5_000), signal: opts?.signal },
          );
          if (chmodRes.exitCode !== 0 || /\[Fail\]/i.test(`${chmodRes.stdout}\n${chmodRes.stderr}`)) {
            throw new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `hdc chmod +x agent.so failed: ${chmodRes.stderr.trim() || chmodRes.stdout.trim() || `exit ${chmodRes.exitCode}`}`,
            );
          }
        }

        this.pushedAgentHashByKey.set(cleanKey, sha256);
      }

      // 3. Allocate loopback port and configure `hdc fport tcp:<localPort> tcp:8012`
      const localPort =
        this.configuredLocalPort ?? (await allocateLoopbackEphemeralPort(this.host));
      const fportRes = await this.runSubprocess(
        this.hdcBin,
        ["-t", cleanKey, "fport", `tcp:${localPort}`, `tcp:${this.remotePort}`],
        { timeoutMs, signal: opts?.signal },
      );
      if (fportRes.exitCode !== 0 || /\[Fail\]/i.test(`${fportRes.stdout}\n${fportRes.stderr}`)) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc fport failed: ${fportRes.stderr.trim() || fportRes.stdout.trim() || `exit ${fportRes.exitCode}`}`,
        );
      }

      // 4. Start `uitest start-daemon singleness`.
      // On real HarmonyOS devices this command daemonizes on-device and exits 0 immediately.
      // When no custom `spawnProcess` is injected, run cleanly via `runSubprocess`; when a
      // custom `spawnProcess` is injected, tolerate an immediate exit 0 cleanly without tearing
      // down the daemon while still failing fast on non-zero exit or spawn errors.
      let child: ChildProcess | null = null;
      const childState: { exitedCode: number | null; spawnError: Error | null } = {
        exitedCode: null,
        spawnError: null,
      };

      try {
        if (!this.hasCustomSpawnProcess) {
          const startRes = await this.runSubprocess(
            this.hdcBin,
            ["-t", cleanKey, "shell", "uitest", "start-daemon", "singleness"],
            { timeoutMs, signal: opts?.signal },
          );
          if (
            startRes.exitCode !== 0 ||
            /\[Fail\]/i.test(`${startRes.stdout}\n${startRes.stderr}`)
          ) {
            throw new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `hdc uitest start-daemon failed: ${startRes.stderr.trim() || startRes.stdout.trim() || `exit ${startRes.exitCode}`}`,
            );
          }
        } else {
          const env = buildSanitizedMobileDriverEnv(process.env, { platform: this.platform });
          child = this.spawnProcess(
            this.hdcBin,
            ["-t", cleanKey, "shell", "uitest", "start-daemon", "singleness"],
            env,
          );
          child.stderr?.resume();
          child.once("error", (err) => {
            childState.spawnError = err;
          });
          child.once("exit", (code) => {
            childState.exitedCode = code ?? 0;
          });
        }

        // Retry loopback TCP connect + initial `Driver.create` handshake while the newly
        // daemonized on-device server finishes binding `:8012` (hdc fport accepts host TCP
        // immediately and EOFs if the remote port is not listening yet).
        const deadline = Date.now() + Math.max(200, timeoutMs);
        let lastErr: unknown = null;
        while (Date.now() < deadline) {
          if (opts?.signal?.aborted) {
            throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS daemon connect aborted");
          }
          if (childState.spawnError) {
            throw new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `Failed to spawn hdc uitest start-daemon: ${childState.spawnError.message}`,
            );
          }
          if (childState.exitedCode !== null && childState.exitedCode !== 0) {
            throw new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `hdc uitest start-daemon exited with code ${childState.exitedCode}`,
            );
          }

          const remaining = Math.max(100, deadline - Date.now());
          const socket = await this.openLoopbackTcpSocket(localPort, {
            timeoutMs: remaining,
            signal: opts?.signal,
          });
          const liveChild =
            child && child.exitCode === null && childState.exitedCode === null ? child : null;
          try {
            return await this.registerSocketAndHandshake(
              cleanKey,
              socket,
              localPort,
              true,
              liveChild,
              {
                timeoutMs: Math.max(100, deadline - Date.now()),
                signal: opts?.signal,
                suppressChildTeardownOnFailure: true,
              },
            );
          } catch (err) {
            lastErr = err;
            if (opts?.signal?.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            const isTransientSocketClose =
              msg.includes("socket closed") || msg.includes("socket error");
            if (!isTransientSocketClose || Date.now() + 50 >= deadline) {
              throw err;
            }
            await delayAbortable(50, opts?.signal);
          }
        }
        throw lastErr instanceof Error
          ? lastErr
          : new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `Timed out connecting to HarmonyOS uitest daemon on ${this.host}:${localPort}`,
            );
      } catch (err) {
        if (child && child.exitCode === null && childState.exitedCode === null) {
          await terminateChildProcessSafely(child, { killTree: this.killTree });
        }
        await this.runSubprocess(
          this.hdcBin,
          ["-t", cleanKey, "fport", "rm", `tcp:${localPort}`, `tcp:${this.remotePort}`],
          { timeoutMs: 3_000 },
        ).catch(() => undefined);
        throw err;
      }
    };

    const promise = doConnect().finally(() => {
      this.connecting.delete(cleanKey);
    });
    this.connecting.set(cleanKey, promise);
    const sess = await promise;
    return sess.driverRef;
  }

  private async ensureSession(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ActiveDaemonSession> {
    const cleanKey = connectKey.trim();
    const existing = this.sessions.get(cleanKey);
    if (existing && !existing.socket.destroyed) {
      return existing;
    }
    await this.connect(cleanKey, opts);
    const active = this.sessions.get(cleanKey);
    if (!active) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `HarmonyOS uitest daemon session unavailable for "${connectKey}"`,
      );
    }
    return active;
  }

  public async click(
    connectKey: string,
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.click",
      { this: sess.driverRef, args: [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))] },
      opts,
    );
  }

  public async doubleClick(
    connectKey: string,
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.doubleClick",
      { this: sess.driverRef, args: [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))] },
      opts,
    );
  }

  public async longClick(
    connectKey: string,
    x: number,
    y: number,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.longClick",
      { this: sess.driverRef, args: [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))] },
      opts,
    );
  }

  public async swipe(
    connectKey: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    velocity = 1200,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.swipe",
      {
        this: sess.driverRef,
        args: [
          Math.max(0, Math.round(x1)),
          Math.max(0, Math.round(y1)),
          Math.max(0, Math.round(x2)),
          Math.max(0, Math.round(y2)),
          Math.max(200, Math.min(4000, Math.round(velocity))),
        ],
      },
      opts,
    );
  }

  public async inputText(
    connectKey: string,
    x: number,
    y: number,
    text: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.inputText",
      {
        this: sess.driverRef,
        args: [{ x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) }, text],
      },
      opts,
    );
  }

  public async pressBack(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.pressBack",
      { this: sess.driverRef, args: [] },
      opts,
    );
  }

  public async pressHome(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendHypiumApiOnSession(
      sess,
      "Driver.pressHome",
      { this: sess.driverRef, args: [] },
      opts,
    );
  }

  public async getDisplaySize(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ width: number; height: number } | null> {
    const sess = await this.ensureSession(connectKey, opts);
    const res = await this.sendHypiumApiOnSession(
      sess,
      "Driver.getDisplaySize",
      { this: sess.driverRef, args: [] },
      opts,
    );
    if (res && typeof res === "object" && !Array.isArray(res)) {
      const rec = res as Record<string, unknown>;
      const width = Number(rec.x ?? rec.width);
      const height = Number(rec.y ?? rec.height);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width: Math.round(width), height: Math.round(height) };
      }
    }
    return null;
  }

  /**
   * Captures the live HarmonyOS UI layout JSON directly over the persistent `:8012` daemon
   * (`Captures` / `captureLayout`), returning the parsed layout JSON object.
   */
  public async captureLayout(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const sess = await this.ensureSession(connectKey, opts);
    const raw = await this.sendCapturesOnSession(sess, "captureLayout", [], opts);
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          "HarmonyOS uitest daemon captureLayout returned empty layout string",
        );
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch (err) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `HarmonyOS uitest daemon captureLayout returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (raw && typeof raw === "object") {
      return raw;
    }
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      "HarmonyOS uitest daemon captureLayout returned no layout object",
    );
  }

  /**
   * Cleanly disconnects a single device session, removes loopback `hdc fport`, and terminates
   * any managed `uitest start-daemon` child process (Windows `EBUSY`-safe).
   */
  public async disconnect(connectKey: string): Promise<void> {
    const cleanKey = connectKey.trim();
    const session = this.sessions.get(cleanKey);
    if (!session) return;
    this.sessions.delete(cleanKey);

    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    this.rejectAllPending(
      session,
      new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS uitest daemon disconnected"),
    );

    session.socket.removeAllListeners();
    session.socket.on("error", () => undefined);
    session.socket.destroy();

    if (session.daemonChild) {
      await terminateChildProcessSafely(session.daemonChild, { killTree: this.killTree });
    }

    if (session.fportManaged && this.hdcBin && this.runSubprocess) {
      await this.runSubprocess(
        this.hdcBin,
        ["-t", cleanKey, "fport", "rm", `tcp:${session.localPort}`, `tcp:${this.remotePort}`],
        { timeoutMs: 3_000 },
      ).catch(() => undefined);
    }
  }

  /**
   * Cleanly tears down all active HarmonyOS daemon sessions.
   */
  public async dispose(): Promise<void> {
    const keys = [...this.sessions.keys()];
    await Promise.all(keys.map((k) => this.disconnect(k)));
  }
}
