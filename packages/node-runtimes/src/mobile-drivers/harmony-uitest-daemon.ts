import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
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
export const DEFAULT_HARMONY_DAEMON_IDLE_TTL_MS = 60_000;
export const DEFAULT_HARMONY_DAEMON_REQUEST_TIMEOUT_MS = 8_000;
export const DEFAULT_HARMONY_DAEMON_CONNECT_TIMEOUT_MS = 5_000;
const MAX_DAEMON_RX_BUFFER_BYTES = 4 * 1024 * 1024;

export interface HarmonyDaemonSubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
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
  rxBuffer: string;
  nextRpcId: number;
  pending: Map<number, PendingRpcRequest>;
  idleTimer: NodeJS.Timeout | null;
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
    session.rxBuffer += chunk.toString("utf8");
    if (session.rxBuffer.length > MAX_DAEMON_RX_BUFFER_BYTES) {
      session.rxBuffer = "";
      void this.disconnect(session.connectKey);
      return;
    }
    let nlIdx = session.rxBuffer.indexOf("\n");
    while (nlIdx >= 0) {
      const line = session.rxBuffer.slice(0, nlIdx).trim();
      session.rxBuffer = session.rxBuffer.slice(nlIdx + 1);
      if (line.length > 0) {
        this.handleResponseLine(session, line);
      }
      nlIdx = session.rxBuffer.indexOf("\n");
    }
  }

  private handleResponseLine(session: ActiveDaemonSession, line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    const rawId = parsed.id ?? parsed.request_id;
    const id = typeof rawId === "number" ? rawId : Number(rawId);
    if (!Number.isInteger(id)) return;
    const req = session.pending.get(id);
    if (!req) return;
    session.pending.delete(id);
    req.cleanup();

    if (parsed.error !== undefined && parsed.error !== null) {
      const errObj =
        typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof parsed.error === "string"
            ? parsed.error
            : "HarmonyOS uitest daemon RPC error";
      req.reject(new MobileCuaError("DRIVER_UNAVAILABLE", msg));
      return;
    }
    req.resolve(parsed.result ?? parsed.value ?? null);
  }

  private sendRpcOnSession(
    session: ActiveDaemonSession,
    method: string,
    params: { this: string | null; args: unknown[] },
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (opts?.signal?.aborted) {
      return Promise.reject(
        new MobileCuaError("DRIVER_UNAVAILABLE", `HarmonyOS daemon ${method} aborted`),
      );
    }
    if (session.socket.destroyed) {
      return Promise.reject(
        new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS uitest daemon socket is closed"),
      );
    }

    this.resetIdleTimer(session);
    const id = session.nextRpcId++;
    const timeoutMs = Math.max(100, opts?.timeoutMs ?? this.requestTimeoutMs);
    const wire = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (!session.pending.delete(id)) return;
        cleanup();
        rejectReq(new MobileCuaError("DRIVER_UNAVAILABLE", `HarmonyOS daemon ${method} aborted`));
      };
      const timer = setTimeout(() => {
        if (!session.pending.delete(id)) return;
        cleanup();
        rejectReq(
          new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `HarmonyOS daemon ${method} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      session.pending.set(id, { resolve: resolveReq, reject: rejectReq, cleanup });
      opts?.signal?.addEventListener("abort", onAbort, { once: true });

      session.socket.write(wire, "utf8", (err) => {
        if (err && session.pending.delete(id)) {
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
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ActiveDaemonSession> {
    const session: ActiveDaemonSession = {
      connectKey,
      socket,
      driverRef: "",
      localPort,
      fportManaged,
      daemonChild,
      rxBuffer: "",
      nextRpcId: 1,
      pending: new Map(),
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
      const createRes = await this.sendRpcOnSession(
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
      if (daemonChild) {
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

      // 2. Push `agent.so` if not already pushed with the same SHA-256
      if (this.pushedAgentHashByKey.get(cleanKey) !== sha256) {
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

      // 4. Spawn persistent `uitest start-daemon singleness` daemon
      const env = buildSanitizedMobileDriverEnv(process.env, { platform: this.platform });
      const child = this.spawnProcess(
        this.hdcBin,
        ["-t", cleanKey, "shell", "uitest", "start-daemon", "singleness"],
        env,
      );
      child.stderr?.resume();

      try {
        const socket = await this.openLoopbackTcpSocket(localPort, {
          timeoutMs,
          signal: opts?.signal,
        });
        return await this.registerSocketAndHandshake(
          cleanKey,
          socket,
          localPort,
          true,
          child,
          opts,
        );
      } catch (err) {
        await terminateChildProcessSafely(child, { killTree: this.killTree });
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
    await this.sendRpcOnSession(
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
    await this.sendRpcOnSession(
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
    await this.sendRpcOnSession(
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
    await this.sendRpcOnSession(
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
    await this.sendRpcOnSession(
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
    await this.sendRpcOnSession(sess, "Driver.pressBack", { this: sess.driverRef, args: [] }, opts);
  }

  public async pressHome(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const sess = await this.ensureSession(connectKey, opts);
    await this.sendRpcOnSession(sess, "Driver.pressHome", { this: sess.driverRef, args: [] }, opts);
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
