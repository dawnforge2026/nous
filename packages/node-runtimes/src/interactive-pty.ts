import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { findExecutableOnPath, killProcessTree } from "./platform/process-tree.js";

export const MAX_PTY_BUFFER_BYTES = 256 * 1024;
const DEFAULT_MAX_EXITED_SESSIONS = 16;
const DEFAULT_EXITED_SESSION_TTL_MS = 10 * 60 * 1000;

const STRIPPED_SECRET_ENV_KEYS = new Set([
  "NOUS_API_TOKEN",
  "NOUS_NODE_ENROLL_TOKEN",
  "FEISHU_APP_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "WEBHOOK_SECRET",
]);

const PYTHON_PTY_BRIDGE_SCRIPT = `
import errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

cols = max(10, int(sys.argv[1]))
rows = max(5, int(sys.argv[2]))
cmd = sys.argv[3:]
if not cmd:
    sys.exit(2)

def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            break
        view = view[written:]

pid, master_fd = pty.fork()
if pid == 0:
    os.environ.setdefault("TERM", "xterm-256color")
    os.environ.setdefault("COLORTERM", "truecolor")
    try:
        os.execvp(cmd[0], cmd)
    except Exception as exc:
        sys.stderr.write(f"exec failed: {exc}\\n")
        os._exit(127)

terminating = False
own_pgid = os.getpgrp()

def collect_session_targets(session_id):
    pgids = {session_id}
    pids = {session_id}
    try:
        fg_pgid = os.tcgetpgrp(master_fd)
        if fg_pgid > 0 and fg_pgid != own_pgid:
            pgids.add(fg_pgid)
    except OSError:
        pass
    if os.path.isdir("/proc"):
        try:
            for name in os.listdir("/proc"):
                if not name.isdigit():
                    continue
                p = int(name)
                try:
                    if os.getsid(p) == session_id:
                        pids.add(p)
                        pg = os.getpgid(p)
                        if pg > 0 and pg != own_pgid:
                            pgids.add(pg)
                except OSError:
                    pass
        except OSError:
            pass
    else:
        try:
            out = subprocess.check_output(["ps", "-axo", "pid=,pgid="], stderr=subprocess.DEVNULL)
            for line in out.decode("utf-8", "ignore").splitlines():
                parts = line.split()
                if len(parts) < 2 or not parts[0].isdigit():
                    continue
                p = int(parts[0])
                try:
                    if os.getsid(p) == session_id:
                        pids.add(p)
                        pg = int(parts[1]) if parts[1].isdigit() else os.getpgid(p)
                        if pg > 0 and pg != own_pgid:
                            pgids.add(pg)
                except OSError:
                    pass
        except Exception:
            pass
    return pgids, pids

def signal_targets(pgids, pids, sig):
    for pg in pgids:
        try:
            os.killpg(pg, sig)
        except OSError:
            pass
    for p in pids:
        try:
            os.kill(p, sig)
        except OSError:
            pass

def any_target_alive(pgids, pids):
    for pg in pgids:
        try:
            os.killpg(pg, 0)
            return True
        except ProcessLookupError:
            pass
        except OSError:
            return True
    for p in pids:
        try:
            os.kill(p, 0)
            return True
        except ProcessLookupError:
            pass
        except OSError:
            return True
    return False

def terminate_child_group(grace_sec=0.4):
    global terminating
    if terminating:
        return
    terminating = True
    # Keep cleanup atomic against follow-up SIGTERM/SIGHUP signals
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        try:
            signal.signal(sig, signal.SIG_IGN)
        except Exception:
            pass

    pgids, pids = collect_session_targets(pid)
    signal_targets(pgids, pids, signal.SIGTERM)

    reaped = False
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        if not reaped:
            try:
                wpid, _ = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    reaped = True
            except ChildProcessError:
                reaped = True
        if reaped and not any_target_alive(pgids, pids):
            break
        time.sleep(0.02)

    # Re-scan session in case a process forked during grace period, then SIGKILL all
    pgids2, pids2 = collect_session_targets(pid)
    pgids |= pgids2
    pids |= pids2
    signal_targets(pgids, pids, signal.SIGKILL)

    if not reaped:
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
    try:
        os.close(master_fd)
    except OSError:
        pass

class _ShutdownRequested(BaseException):
    def __init__(self, signum):
        self.signum = signum

def _on_shutdown_signal(signum, _frame):
    raise _ShutdownRequested(signum)

signal.signal(signal.SIGTERM, _on_shutdown_signal)
signal.signal(signal.SIGHUP, _on_shutdown_signal)

def apply_winsize(c, r):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(5, r), max(10, c), 0, 0))
        os.killpg(pid, signal.SIGWINCH)
    except Exception:
        pass

apply_winsize(cols, rows)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
ctrl_fd = 3
try:
    os.fstat(ctrl_fd)
    has_ctrl = True
except OSError:
    has_ctrl = False

ctrl_buf = b""

def drain_master():
    while True:
        r2, _, _ = select.select([master_fd], [], [], 0.02)
        if master_fd not in r2:
            break
        try:
            rem = os.read(master_fd, 4096)
        except OSError:
            break
        if not rem:
            break
        try:
            write_all(stdout_fd, rem)
        except OSError:
            break

try:
    while True:
        rfds = [master_fd, stdin_fd]
        if has_ctrl:
            rfds.append(ctrl_fd)
        try:
            ready, _, _ = select.select(rfds, [], [], 0.1)
        except InterruptedError:
            continue

        if master_fd in ready:
            try:
                data = os.read(master_fd, 4096)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            try:
                write_all(stdout_fd, data)
            except OSError:
                terminate_child_group(0.4)
                sys.exit(0)

        if stdin_fd in ready:
            data = os.read(stdin_fd, 4096)
            if not data:
                # Parent closed stdin or died: terminate the spawned child process group cleanly
                terminate_child_group(0.4)
                sys.exit(0)
            else:
                try:
                    write_all(master_fd, data)
                except OSError:
                    pass

        if has_ctrl and ctrl_fd in ready:
            chunk = os.read(ctrl_fd, 4096)
            if not chunk:
                has_ctrl = False
            else:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    try:
                        msg = json.loads(line.decode("utf-8", "ignore"))
                        if "cols" in msg and "rows" in msg:
                            apply_winsize(int(msg["cols"]), int(msg["rows"]))
                    except Exception:
                        pass

        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            drain_master()
            try:
                os.close(master_fd)
            except OSError:
                pass
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            sys.exit(code & 0xFF)
except _ShutdownRequested as exc:
    terminate_child_group(0.4)
    sys.exit(128 + exc.signum)

try:
    _, status = os.waitpid(pid, 0)
    try:
        os.close(master_fd)
    except OSError:
        pass
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
    sys.exit(code & 0xFF)
except ChildProcessError:
    sys.exit(0)
`.trim();

/**
 * Trims `text` to the longest trailing suffix whose UTF-8 byte length is `<= maxBytes`,
 * advancing past any UTF-8 continuation bytes (`0x80..0xBF`) so multi-byte characters
 * (CJK, emoji) are NEVER split and U+FFFD replacement characters are NEVER introduced.
 */
export function sliceTrailingUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Byte-accurate UTF-8 scrollback ring buffer (default 256 KiB).
 * Evicts oldest chunks and trims boundary chunks strictly by `Buffer.byteLength`
 * on clean UTF-8 code-point boundaries (never UTF-16 `.slice()`).
 */
export class Utf8ByteRingBuffer {
  private readonly chunks: Array<{ text: string; bytes: number }> = [];
  private headIndex = 0;
  private totalBytes = 0;

  constructor(public readonly maxBytes = MAX_PTY_BUFFER_BYTES) {}

  public get byteLength(): number {
    return this.totalBytes;
  }

  public push(text: string): void {
    if (!text || this.maxBytes <= 0) return;
    const chunkBytes = Buffer.byteLength(text, "utf8");
    if (chunkBytes >= this.maxBytes) {
      this.clear();
      const trimmed = sliceTrailingUtf8Bytes(text, this.maxBytes);
      if (trimmed) {
        const bytes = Buffer.byteLength(trimmed, "utf8");
        this.chunks.push({ text: trimmed, bytes });
        this.totalBytes = bytes;
      }
      return;
    }

    this.chunks.push({ text, bytes: chunkBytes });
    this.totalBytes += chunkBytes;

    while (this.totalBytes > this.maxBytes && this.headIndex < this.chunks.length) {
      const oldest = this.chunks[this.headIndex]!;
      const overflow = this.totalBytes - this.maxBytes;
      if (oldest.bytes <= overflow) {
        this.totalBytes -= oldest.bytes;
        this.headIndex += 1;
      } else {
        const keepBytes = oldest.bytes - overflow;
        const kept = sliceTrailingUtf8Bytes(oldest.text, keepBytes);
        const keptBytes = Buffer.byteLength(kept, "utf8");
        this.totalBytes -= oldest.bytes - keptBytes;
        if (keptBytes === 0) {
          this.headIndex += 1;
        } else {
          oldest.text = kept;
          oldest.bytes = keptBytes;
        }
        break;
      }
    }

    if (this.headIndex > 64 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.headIndex);
      this.headIndex = 0;
    }
  }

  public toString(): string {
    if (this.headIndex >= this.chunks.length) return "";
    if (this.headIndex === 0) {
      return this.chunks.map((c) => c.text).join("");
    }
    return this.chunks
      .slice(this.headIndex)
      .map((c) => c.text)
      .join("");
  }

  public clear(): void {
    this.chunks.length = 0;
    this.headIndex = 0;
    this.totalBytes = 0;
  }
}

export interface InteractivePtyInfo {
  name: string;
  address: string;
  cwd: string;
  command: string[];
  pid?: number;
  status: "running" | "exited";
  exitCode: number | null;
  backend: "builtin";
  isRealPty: boolean;
  cols: number;
  rows: number;
}

export interface InteractivePtyStartOptions {
  name: string;
  cwd?: string;
  command?: string[];
  cols?: number;
  rows?: number;
  env?: Record<string, string | undefined>;
}

export interface InteractivePtySubscriber {
  onData: (chunk: string) => void;
  onExit?: (exitCode: number | null) => void;
}

export interface InteractivePtyManagerOptions {
  /** Maximum exited PTY sessions retained for post-exit history reads (default 16). */
  maxExitedSessions?: number;
  /** Time in ms after exit before an exited PTY session is automatically evicted (default 10 min). */
  exitedSessionTtlMs?: number;
  /** Maximum scrollback ring buffer size in UTF-8 bytes per session (default 256 KiB). */
  maxBufferBytes?: number;
}

interface ManagedPtySession {
  info: InteractivePtyInfo;
  child: ChildProcess;
  ctrlStream: Writable | null;
  ringBuffer: Utf8ByteRingBuffer;
  subscribers: Set<InteractivePtySubscriber>;
  closePromise: Promise<void>;
  exitedAt: number | null;
  evictTimer: NodeJS.Timeout | null;
}

export function getDefaultPtyShell(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") {
    const pwsh = findExecutableOnPath("pwsh");
    if (pwsh) return [pwsh, "-NoLogo"];
    const powershell = findExecutableOnPath("powershell");
    if (powershell) return [powershell, "-NoLogo"];
    return [process.env.COMSPEC || "cmd.exe"];
  }
  const envShell = process.env.SHELL?.trim();
  if (envShell && existsSync(envShell)) {
    return [envShell];
  }
  if (platform === "darwin") {
    const zsh = findExecutableOnPath("zsh");
    if (zsh) return [zsh];
  }
  const bash = findExecutableOnPath("bash");
  if (bash) return [bash];
  return [findExecutableOnPath("sh") ?? "/bin/sh"];
}

export function getDefaultPtyCwd(allowedRoots: string[] = []): string {
  for (const root of allowedRoots) {
    const abs = resolve(root);
    if (existsSync(abs)) return abs;
  }
  return homedir();
}

function buildSanitizedPtyEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIPPED_SECRET_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || STRIPPED_SECRET_ENV_KEYS.has(k)) continue;
      env[k] = v;
    }
  }
  if (!env.TERM) env.TERM = "xterm-256color";
  if (!env.COLORTERM) env.COLORTERM = "truecolor";
  return env;
}

/**
 * Built-in cross-platform interactive PTY manager:
 * - On Linux/macOS: allocates a real OS pseudo-terminal via `python3` (`pty.fork` + `TIOCSWINSZ` resize
 *   over FD 3, with `SIGTERM`/`SIGHUP`/EOF child process-group cleanup), falling back cleanly to a piped child shell if Python is unavailable.
 * - On Windows: launches `pwsh`/`powershell`/`cmd.exe` cleanly with piped stdio and `taskkill /T /F` teardown.
 * - Keeps a byte-accurate UTF-8 scrollback ring buffer (256 KiB) with streaming `StringDecoder("utf8")`
 *   and bounded exited-session eviction so memory cannot grow unbounded.
 */
export class InteractivePtyManager {
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly maxExitedSessions: number;
  private readonly exitedSessionTtlMs: number;
  private readonly maxBufferBytes: number;

  constructor(opts: InteractivePtyManagerOptions = {}) {
    this.maxExitedSessions = Math.max(0, Math.trunc(opts.maxExitedSessions ?? DEFAULT_MAX_EXITED_SESSIONS));
    this.exitedSessionTtlMs = Math.max(0, Math.trunc(opts.exitedSessionTtlMs ?? DEFAULT_EXITED_SESSION_TTL_MS));
    this.maxBufferBytes = Math.max(1024, Math.trunc(opts.maxBufferBytes ?? MAX_PTY_BUFFER_BYTES));
  }

  private evictManagedSession(name: string, sess: ManagedPtySession): void {
    if (sess.evictTimer) {
      clearTimeout(sess.evictTimer);
      sess.evictTimer = null;
    }
    if (this.sessions.get(name) === sess) {
      this.sessions.delete(name);
    }
    sess.ringBuffer.clear();
    sess.subscribers.clear();
  }

  private pruneExitedSessions(): void {
    const now = Date.now();
    const exited: Array<[string, ManagedPtySession]> = [];
    for (const [name, sess] of this.sessions.entries()) {
      if (sess.info.status !== "exited") continue;
      if (
        this.exitedSessionTtlMs > 0 &&
        sess.exitedAt !== null &&
        now - sess.exitedAt >= this.exitedSessionTtlMs
      ) {
        this.evictManagedSession(name, sess);
        continue;
      }
      exited.push([name, sess]);
    }
    if (exited.length <= this.maxExitedSessions) return;
    exited.sort((a, b) => (a[1].exitedAt ?? 0) - (b[1].exitedAt ?? 0));
    const toEvict = exited.length - this.maxExitedSessions;
    for (let i = 0; i < toEvict; i++) {
      const [name, sess] = exited[i]!;
      this.evictManagedSession(name, sess);
    }
  }

  public list(): InteractivePtyInfo[] {
    this.pruneExitedSessions();
    return [...this.sessions.values()].map((s) => ({ ...s.info }));
  }

  public has(name: string): boolean {
    this.pruneExitedSessions();
    return this.sessions.has(name);
  }

  public get(name: string): InteractivePtyInfo | null {
    this.pruneExitedSessions();
    const sess = this.sessions.get(name);
    return sess ? { ...sess.info } : null;
  }

  public start(opts: InteractivePtyStartOptions): InteractivePtyInfo {
    const name = opts.name.trim();
    if (!name) throw new Error("PTY terminal name is required");

    this.pruneExitedSessions();
    const existing = this.sessions.get(name);
    if (existing && existing.info.status === "running") {
      throw new Error(`PTY terminal "${name}" is already running`);
    }
    if (existing) {
      this.evictManagedSession(name, existing);
    }

    const cwd = resolve(opts.cwd?.trim() || getDefaultPtyCwd());
    const command = opts.command && opts.command.length > 0 ? opts.command : getDefaultPtyShell();
    const cols = Math.max(10, Math.min(500, Math.trunc(opts.cols ?? 100)));
    const rows = Math.max(5, Math.min(200, Math.trunc(opts.rows ?? 30)));
    const env = buildSanitizedPtyEnv(opts.env);

    let child: ChildProcess;
    let ctrlStream: Writable | null = null;
    let isRealPty = false;

    if (process.platform !== "win32") {
      const pythonBin = findExecutableOnPath("python3") ?? findExecutableOnPath("python");
      if (pythonBin) {
        isRealPty = true;
        child = spawn(
          pythonBin,
          ["-u", "-c", PYTHON_PTY_BRIDGE_SCRIPT, String(cols), String(rows), ...command],
          {
            cwd,
            env,
            detached: true,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
          },
        );
        ctrlStream = (child.stdio[3] as Writable | null) ?? null;
        ctrlStream?.on("error", () => undefined);
      } else {
        child = spawn(command[0]!, command.slice(1), {
          cwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      }
    } else {
      child = spawn(command[0]!, command.slice(1), {
        cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    const info: InteractivePtyInfo = {
      name,
      address: `builtin://${name}`,
      cwd,
      command,
      pid: child.pid,
      status: "running",
      exitCode: null,
      backend: "builtin",
      isRealPty,
      cols,
      rows,
    };

    let resolveClosed!: () => void;
    const closePromise = new Promise<void>((r) => {
      resolveClosed = r;
    });

    const managed: ManagedPtySession = {
      info,
      child,
      ctrlStream,
      ringBuffer: new Utf8ByteRingBuffer(this.maxBufferBytes),
      subscribers: new Set(),
      closePromise,
      exitedAt: null,
      evictTimer: null,
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const appendDecodedText = (text: string) => {
      if (!text) return;
      managed.ringBuffer.push(text);
      for (const sub of managed.subscribers) {
        try {
          sub.onData(text);
        } catch {
          // ignore subscriber errors
        }
      }
    };

    child.stdout?.on("data", (chunkBuf: Buffer) => {
      appendDecodedText(stdoutDecoder.write(chunkBuf));
    });
    child.stderr?.on("data", (chunkBuf: Buffer) => {
      appendDecodedText(stderrDecoder.write(chunkBuf));
    });
    child.stdin?.on("error", () => undefined);

    child.once("error", (err) => {
      appendDecodedText(`\r\n[pty error] ${err.message}\r\n`);
    });

    child.once("close", (code) => {
      const trailingStdout = stdoutDecoder.end();
      if (trailingStdout) appendDecodedText(trailingStdout);
      const trailingStderr = stderrDecoder.end();
      if (trailingStderr) appendDecodedText(trailingStderr);

      managed.info.status = "exited";
      managed.info.exitCode = code;
      managed.exitedAt = Date.now();
      for (const sub of managed.subscribers) {
        try {
          sub.onExit?.(code);
        } catch {
          // ignore
        }
      }
      resolveClosed();

      if (this.sessions.get(name) === managed) {
        if (this.maxExitedSessions === 0) {
          this.evictManagedSession(name, managed);
        } else {
          if (this.exitedSessionTtlMs > 0) {
            managed.evictTimer = setTimeout(() => {
              this.evictManagedSession(name, managed);
            }, this.exitedSessionTtlMs);
            managed.evictTimer.unref?.();
          }
          this.pruneExitedSessions();
        }
      }
    });

    this.sessions.set(name, managed);
    return { ...info };
  }

  public getHistory(name: string): string {
    const sess = this.sessions.get(name);
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    return sess.ringBuffer.toString();
  }

  public read(name: string, lines = 120): string {
    const history = this.getHistory(name);
    const allLines = history.replace(/\r\n/g, "\n").split("\n");
    const cap = Math.max(1, Math.min(2000, Math.trunc(lines)));
    return allLines.slice(-cap).join("\n");
  }

  public writeRaw(name: string, data: string): void {
    const sess = this.sessions.get(name);
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    if (sess.info.status !== "running" || !sess.child.stdin || sess.child.stdin.destroyed) {
      throw new Error(`PTY terminal "${name}" is no longer running`);
    }
    const payload =
      !sess.info.isRealPty && process.platform === "win32"
        ? data.replace(/\r(?!\n)/g, "\r\n")
        : !sess.info.isRealPty
          ? data.replace(/\r(?!\n)/g, "\n")
          : data;
    sess.child.stdin.write(payload);
  }

  public write(name: string, text: string, enter = true): void {
    const sess = this.sessions.get(name);
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    const eol = enter ? (sess.info.isRealPty ? "\r" : process.platform === "win32" ? "\r\n" : "\n") : "";
    this.writeRaw(name, `${text}${eol}`);
  }

  public resize(name: string, cols: number, rows: number): void {
    const sess = this.sessions.get(name);
    if (!sess) return;
    const safeCols = Math.max(10, Math.min(500, Math.trunc(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.trunc(rows)));
    sess.info.cols = safeCols;
    sess.info.rows = safeRows;
    if (sess.ctrlStream && !sess.ctrlStream.destroyed) {
      try {
        sess.ctrlStream.write(`${JSON.stringify({ cols: safeCols, rows: safeRows })}\n`);
      } catch {
        // ignore pipe closed race
      }
    }
  }

  public subscribe(name: string, sub: InteractivePtySubscriber): () => void {
    const sess = this.sessions.get(name);
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    sess.subscribers.add(sub);
    return () => {
      sess.subscribers.delete(sub);
    };
  }

  public async kill(name: string): Promise<void> {
    const sess = this.sessions.get(name);
    if (!sess) return;
    if (sess.evictTimer) {
      clearTimeout(sess.evictTimer);
      sess.evictTimer = null;
    }
    this.sessions.delete(name);
    try {
      sess.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      sess.ctrlStream?.end();
    } catch {
      // ignore
    }
    if (sess.info.status === "running" && sess.child.pid) {
      await killProcessTree(sess.child.pid, 1500);
    }
    await Promise.race([sess.closePromise, new Promise((r) => setTimeout(r, 2000))]);
    sess.ringBuffer.clear();
    sess.subscribers.clear();
  }

  public async dispose(): Promise<void> {
    const names = [...this.sessions.keys()];
    await Promise.allSettled(names.map((n) => this.kill(n)));
  }
}
