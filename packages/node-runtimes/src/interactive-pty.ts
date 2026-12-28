import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  isAttentionTerminalState,
  type TerminalAgentState,
  type TerminalStatusEntry,
} from "@nous/protocol";
import {
  computeTerminalAttentionFingerprint,
  DEFAULT_HERDR_MAX_SNIPPET_CHARS,
  DEFAULT_HERDR_SNIPPET_LINES,
  normalizeHerdrTerminalState,
  redactTerminalSnippet,
  stripAnsiAndControlChars,
} from "./herdr-status.js";
import {
  findExecutableOnPath,
  killProcessTree,
  sanitizeSubprocessEnv,
} from "./platform/process-tree.js";

export const MAX_PTY_BUFFER_BYTES = 256 * 1024;
const DEFAULT_MAX_EXITED_SESSIONS = 16;
const DEFAULT_EXITED_SESSION_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_BUILTIN_PTY_PROMPT_IDLE_MS = 1500;
const MAX_OSC_7501_BUFFER_CHARS = 4096;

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
    except Exception:
        pass
    pgids = {pid}
    try:
        fg_pgid = os.tcgetpgrp(master_fd)
        if fg_pgid > 0 and fg_pgid != own_pgid:
            pgids.add(fg_pgid)
    except OSError:
        pass
    for pg in pgids:
        try:
            os.killpg(pg, signal.SIGWINCH)
        except OSError:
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

export interface Osc7501Event {
  state: TerminalAgentState;
  rawState: string;
  agent?: string;
  turn?: number;
  message?: string;
}

function parseOsc7501Payload(rawPayload: string): Osc7501Event | null {
  const trimmed = rawPayload.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const rawState =
        typeof obj.state === "string"
          ? obj.state.trim()
          : typeof obj.status === "string"
            ? obj.status.trim()
            : "";
      const state = normalizeHerdrTerminalState(
        typeof obj.state === "string" ? obj.state : undefined,
        typeof obj.status === "string" ? obj.status : undefined,
      );
      if (state === "unknown" && !rawState) return null;
      const agent = typeof obj.agent === "string" && obj.agent.trim() ? obj.agent.trim() : undefined;
      const turn =
        typeof obj.turn === "number" && Number.isFinite(obj.turn) && obj.turn >= 0
          ? Math.trunc(obj.turn)
          : undefined;
      const message =
        typeof obj.message === "string" && obj.message.trim()
          ? obj.message.trim()
          : typeof obj.prompt === "string" && obj.prompt.trim()
            ? obj.prompt.trim()
            : undefined;
      return {
        state,
        rawState: rawState || state,
        ...(agent ? { agent } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(message ? { message } : {}),
      };
    } catch {
      // Fall through to token/kv parser
    }
  }

  let rawState: string | undefined;
  let rawStatus: string | undefined;
  let agent: string | undefined;
  let turn: number | undefined;
  let message: string | undefined;

  const parts = trimmed.split(";").map((p) => p.trim()).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0) {
      const key = part.slice(0, eqIdx).trim().toLowerCase();
      const val = part.slice(eqIdx + 1).trim();
      if (!val) continue;
      if (key === "state") rawState = val;
      else if (key === "status") rawStatus = val;
      else if (key === "agent" || key === "kind") agent = val;
      else if (key === "turn") {
        const parsedTurn = Number.parseInt(val, 10);
        if (Number.isFinite(parsedTurn) && parsedTurn >= 0) turn = parsedTurn;
      } else if (key === "message" || key === "prompt" || key === "reason") {
        message = val;
      }
    } else if (i === 0 && !rawState) {
      rawState = part;
    }
  }

  const state = normalizeHerdrTerminalState(rawState, rawStatus);
  if (state === "unknown" && !rawState && !rawStatus) return null;
  return {
    state,
    rawState: rawState ?? rawStatus ?? state,
    ...(agent ? { agent } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(message ? { message } : {}),
  };
}

/**
 * Lightweight streaming parser for OSC 7501 terminal agent status markers:
 * `\x1b]7501;<payload>\x07` (BEL) or `\x1b]7501;<payload>\x1b\\` (ST),
 * safely handling sequences split across arbitrary PTY output chunk boundaries.
 */
export class Osc7501StreamParser {
  private pending = "";

  public feed(chunk: string): Osc7501Event[] {
    if (!chunk) return [];
    const data = this.pending + chunk;
    this.pending = "";
    const events: Osc7501Event[] = [];

    let cursor = 0;
    while (cursor < data.length) {
      const escIdx = data.indexOf("\x1b", cursor);
      if (escIdx < 0) break;

      const remaining = data.slice(escIdx);
      const prefix = "\x1b]7501;";
      if (remaining.length < prefix.length) {
        if (prefix.startsWith(remaining)) {
          this.pending = remaining;
        }
        break;
      }

      if (!remaining.startsWith(prefix)) {
        cursor = escIdx + 1;
        continue;
      }

      const bodyStart = escIdx + prefix.length;
      let termIdx = -1;
      let termLen = 0;
      for (let i = bodyStart; i < data.length; i++) {
        const ch = data.charCodeAt(i);
        if (ch === 0x07) {
          termIdx = i;
          termLen = 1;
          break;
        }
        if (ch === 0x1b) {
          if (i + 1 >= data.length) {
            // Possible split ST (`\x1b\\`) across next chunk
            const slice = data.slice(escIdx);
            this.pending = slice.length <= MAX_OSC_7501_BUFFER_CHARS ? slice : "";
            return events;
          }
          if (data.charCodeAt(i + 1) === 0x5c) {
            termIdx = i;
            termLen = 2;
            break;
          }
          // Interrupted by another escape sequence; abandon malformed OSC 7501
          cursor = i;
          termIdx = -2;
          break;
        }
      }

      if (termIdx === -2) {
        continue;
      }
      if (termIdx < 0) {
        const slice = data.slice(escIdx);
        this.pending = slice.length <= MAX_OSC_7501_BUFFER_CHARS ? slice : "";
        break;
      }

      const payload = data.slice(bodyStart, termIdx);
      const parsed = parseOsc7501Payload(payload);
      if (parsed) {
        events.push(parsed);
      }
      cursor = termIdx + termLen;
    }

    return events;
  }

  public reset(): void {
    this.pending = "";
  }
}

const PROMPT_IDLE_PATTERNS: readonly RegExp[] = [
  /(?:\[(?:y\/n|n\/y|yes\/no)\]|\((?:y\/n|n\/y|yes\/no)\))\s*:?\s*$/i,
  /(?:press (?:enter|return|any key)(?:\s+to\s+continue)?|continue\?|proceed\?|are you sure\??|approve\??|confirm\??)\s*$/i,
  /(?:enter [^\n]{1,48}|select [^\n]{1,48}|choose [^\n]{1,48}|password|passphrase|otp|verification code)\s*:\s*$/i,
];

/**
 * Conservative prompt-idle detector for interactive built-in PTY sessions that do not emit
 * OSC 7501 markers. Returns `true` only when the trailing non-empty output line clearly
 * asks for human confirmation, selection, or credential input (never ordinary idle shell prompts).
 */
export function detectPromptIdleAttention(rawTail: string): boolean {
  if (!rawTail) return false;
  const cleaned = stripAnsiAndControlChars(rawTail);
  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  const lastLine = lines[lines.length - 1]!;
  if (lastLine.length > 240) return false;
  return PROMPT_IDLE_PATTERNS.some((re) => re.test(lastLine));
}

export interface InteractivePtyStatusChangeEvent {
  kind: "upsert" | "remove";
  entry: TerminalStatusEntry;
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
  state?: TerminalAgentState;
  agent?: string;
  turn?: number;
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
  /** Idle ms after interactive prompt output before surfacing `waiting_input` (default 1500ms; 0 disables). */
  promptIdleTimeoutMs?: number;
  /** Number of tail lines captured into redacted attention snippets (default 20). */
  snippetLines?: number;
  /** Max redacted snippet length in chars (default 1024). */
  maxSnippetChars?: number;
  /** Optional listener invoked whenever a built-in PTY session changes attention/lifecycle state. */
  onStatusChange?: (event: InteractivePtyStatusChangeEvent) => void;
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
  oscParser: Osc7501StreamParser;
  attentionState: TerminalAgentState;
  attentionSource: "lifecycle" | "osc7501" | "prompt_idle";
  rawState?: string;
  agent?: string;
  turn: number;
  snippet?: string;
  fingerprint?: string;
  promptIdleTimer: NodeJS.Timeout | null;
  lastEmittedKey: string;
  removedEmitted: boolean;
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
  const env = sanitizeSubprocessEnv(process.env, extraEnv);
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
  private readonly statusListeners = new Set<(event: InteractivePtyStatusChangeEvent) => void>();
  private readonly maxExitedSessions: number;
  private readonly exitedSessionTtlMs: number;
  private readonly maxBufferBytes: number;
  private readonly promptIdleTimeoutMs: number;
  private readonly snippetLines: number;
  private readonly maxSnippetChars: number;

  constructor(opts: InteractivePtyManagerOptions = {}) {
    this.maxExitedSessions = Math.max(0, Math.trunc(opts.maxExitedSessions ?? DEFAULT_MAX_EXITED_SESSIONS));
    this.exitedSessionTtlMs = Math.max(0, Math.trunc(opts.exitedSessionTtlMs ?? DEFAULT_EXITED_SESSION_TTL_MS));
    this.maxBufferBytes = Math.max(1024, Math.trunc(opts.maxBufferBytes ?? MAX_PTY_BUFFER_BYTES));
    this.promptIdleTimeoutMs = Math.max(
      0,
      Math.trunc(opts.promptIdleTimeoutMs ?? DEFAULT_BUILTIN_PTY_PROMPT_IDLE_MS),
    );
    this.snippetLines = Math.max(
      1,
      Math.min(200, Math.trunc(opts.snippetLines ?? DEFAULT_HERDR_SNIPPET_LINES)),
    );
    this.maxSnippetChars = Math.max(
      64,
      Math.min(1024, Math.trunc(opts.maxSnippetChars ?? DEFAULT_HERDR_MAX_SNIPPET_CHARS)),
    );
    if (opts.onStatusChange) {
      this.statusListeners.add(opts.onStatusChange);
    }
  }

  public onStatusChange(listener: (event: InteractivePtyStatusChangeEvent) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private resolveSessionName(nameOrAddress: string): string {
    if (this.sessions.has(nameOrAddress)) return nameOrAddress;
    if (nameOrAddress.startsWith("builtin://")) {
      const stripped = nameOrAddress.slice("builtin://".length);
      if (this.sessions.has(stripped)) return stripped;
    }
    return nameOrAddress;
  }

  private clearPromptIdleTimer(sess: ManagedPtySession): void {
    if (sess.promptIdleTimer) {
      clearTimeout(sess.promptIdleTimer);
      sess.promptIdleTimer = null;
    }
  }

  private readSessionTail(sess: ManagedPtySession, lines = this.snippetLines): string {
    const history = sess.ringBuffer.toString();
    const allLines = history.replace(/\r\n/g, "\n").split("\n");
    const cap = Math.max(1, Math.min(2000, Math.trunc(lines)));
    return allLines.slice(-cap).join("\n");
  }

  private buildStatusEntry(sess: ManagedPtySession): TerminalStatusEntry {
    return {
      address: sess.info.address,
      name: sess.info.name,
      ...(sess.agent ? { agent: sess.agent } : {}),
      state: sess.attentionState,
      ...(sess.rawState ? { rawState: sess.rawState } : {}),
      status: sess.info.status,
      turn: sess.turn,
      cwd: sess.info.cwd,
      ...(sess.snippet !== undefined ? { snippet: sess.snippet } : {}),
      ...(sess.fingerprint !== undefined ? { fingerprint: sess.fingerprint } : {}),
    };
  }

  private syncSessionAttentionMetadata(
    sess: ManagedPtySession,
    opts?: { messageHint?: string; fallbackSnippet?: string },
  ): void {
    sess.info.state = sess.attentionState;
    sess.info.agent = sess.agent;
    sess.info.turn = sess.turn;

    if (isAttentionTerminalState(sess.attentionState)) {
      const tailRaw = this.readSessionTail(sess, this.snippetLines);
      const rawCandidate =
        opts?.messageHint && !tailRaw.includes(opts.messageHint)
          ? tailRaw.trim()
            ? `${tailRaw}\n${opts.messageHint}`
            : opts.messageHint
          : tailRaw.trim()
            ? tailRaw
            : (opts?.fallbackSnippet ?? "");
      const redacted = redactTerminalSnippet(rawCandidate, this.maxSnippetChars);
      sess.snippet = redacted.length > 0 ? redacted : undefined;
      sess.fingerprint = computeTerminalAttentionFingerprint({
        state: sess.attentionState,
        turn: sess.turn,
        snippet: sess.snippet ?? null,
      });
    } else {
      sess.snippet = undefined;
      sess.fingerprint = undefined;
    }
  }

  private notifyStatusListeners(event: InteractivePtyStatusChangeEvent): void {
    for (const listener of this.statusListeners) {
      try {
        listener(event);
      } catch {
        // never break PTY runtime due to status listener failure
      }
    }
  }

  private emitStatusIfChanged(sess: ManagedPtySession): void {
    const entry = this.buildStatusEntry(sess);
    const key = JSON.stringify([
      entry.address,
      entry.name ?? "",
      entry.agent ?? "",
      entry.state,
      entry.turn ?? 0,
      entry.snippet ?? "",
      entry.fingerprint ?? "",
    ]);
    if (key === sess.lastEmittedKey) return;
    sess.lastEmittedKey = key;
    this.notifyStatusListeners({ kind: "upsert", entry });
  }

  private emitRemovedOnce(sess: ManagedPtySession): void {
    if (sess.removedEmitted) return;
    sess.removedEmitted = true;
    const entry: TerminalStatusEntry = {
      address: sess.info.address,
      name: sess.info.name,
      ...(sess.agent ? { agent: sess.agent } : {}),
      state: "exited",
      rawState: "closed",
      status: "exited",
      turn: sess.turn,
      cwd: sess.info.cwd,
    };
    this.notifyStatusListeners({ kind: "remove", entry });
  }

  private schedulePromptIdleCheck(sess: ManagedPtySession): void {
    this.clearPromptIdleTimer(sess);
    if (
      this.promptIdleTimeoutMs <= 0 ||
      sess.info.status !== "running" ||
      sess.attentionSource === "osc7501"
    ) {
      return;
    }
    sess.promptIdleTimer = setTimeout(() => {
      sess.promptIdleTimer = null;
      if (sess.info.status !== "running" || sess.attentionSource === "osc7501") return;
      const tail = this.readSessionTail(sess, this.snippetLines);
      if (!detectPromptIdleAttention(tail)) return;
      if (sess.attentionState !== "waiting_input" || sess.attentionSource !== "prompt_idle") {
        sess.turn += 1;
      }
      sess.attentionState = "waiting_input";
      sess.attentionSource = "prompt_idle";
      sess.rawState = "prompt_idle";
      this.syncSessionAttentionMetadata(sess);
      this.emitStatusIfChanged(sess);
    }, this.promptIdleTimeoutMs);
    sess.promptIdleTimer.unref?.();
  }

  public getTerminalStatusEntries(): TerminalStatusEntry[] {
    this.pruneExitedSessions();
    return [...this.sessions.values()].map((s) => this.buildStatusEntry(s));
  }

  private evictManagedSession(name: string, sess: ManagedPtySession): void {
    this.clearPromptIdleTimer(sess);
    if (sess.evictTimer) {
      clearTimeout(sess.evictTimer);
      sess.evictTimer = null;
    }
    if (this.sessions.get(name) === sess) {
      this.sessions.delete(name);
    }
    this.emitRemovedOnce(sess);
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
    return this.sessions.has(this.resolveSessionName(name));
  }

  public get(name: string): InteractivePtyInfo | null {
    this.pruneExitedSessions();
    const sess = this.sessions.get(this.resolveSessionName(name));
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
      state: "running",
      turn: 0,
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
      oscParser: new Osc7501StreamParser(),
      attentionState: "running",
      attentionSource: "lifecycle",
      rawState: "running",
      turn: 0,
      promptIdleTimer: null,
      lastEmittedKey: "",
      removedEmitted: false,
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

      const oscEvents = managed.oscParser.feed(text);
      if (oscEvents.length > 0) {
        this.clearPromptIdleTimer(managed);
        let lastMessageHint: string | undefined;
        for (const ev of oscEvents) {
          if (ev.agent) {
            managed.agent = ev.agent;
          }
          if (ev.turn !== undefined) {
            managed.turn = ev.turn;
          } else if (
            isAttentionTerminalState(ev.state) &&
            (managed.attentionState !== ev.state || managed.attentionSource !== "osc7501")
          ) {
            managed.turn += 1;
          }
          managed.attentionState = ev.state;
          managed.attentionSource = "osc7501";
          managed.rawState = ev.rawState;
          if (ev.message) {
            lastMessageHint = ev.message;
          }
        }
        this.syncSessionAttentionMetadata(managed, { messageHint: lastMessageHint });
        this.emitStatusIfChanged(managed);
      } else if (managed.info.status === "running") {
        if (
          managed.attentionSource === "prompt_idle" &&
          isAttentionTerminalState(managed.attentionState) &&
          stripAnsiAndControlChars(text).trim().length > 0
        ) {
          managed.attentionState = "running";
          managed.attentionSource = "lifecycle";
          managed.rawState = "running";
          this.syncSessionAttentionMetadata(managed);
          this.emitStatusIfChanged(managed);
        }
        if (managed.attentionSource !== "osc7501") {
          this.schedulePromptIdleCheck(managed);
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
      this.clearPromptIdleTimer(managed);
      const trailingStdout = stdoutDecoder.end();
      if (trailingStdout) appendDecodedText(trailingStdout);
      const trailingStderr = stderrDecoder.end();
      if (trailingStderr) appendDecodedText(trailingStderr);

      managed.info.status = "exited";
      managed.info.exitCode = code;
      managed.exitedAt = Date.now();

      if (typeof code === "number" && code !== 0) {
        managed.turn += 1;
        managed.attentionState = "errored";
        managed.attentionSource = "lifecycle";
        managed.rawState = `exit_${code}`;
        this.syncSessionAttentionMetadata(managed, {
          fallbackSnippet: `Process exited with code ${code}`,
        });
        this.emitStatusIfChanged(managed);
      } else {
        managed.attentionState = "exited";
        managed.attentionSource = "lifecycle";
        managed.rawState = "exited";
        this.syncSessionAttentionMetadata(managed);
        this.emitStatusIfChanged(managed);
      }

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
    this.emitStatusIfChanged(managed);
    return { ...info };
  }

  public getHistory(name: string): string {
    const sess = this.sessions.get(this.resolveSessionName(name));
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
    const sess = this.sessions.get(this.resolveSessionName(name));
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    if (sess.info.status !== "running" || !sess.child.stdin || sess.child.stdin.destroyed) {
      throw new Error(`PTY terminal "${name}" is no longer running`);
    }
    this.clearPromptIdleTimer(sess);
    if (isAttentionTerminalState(sess.attentionState)) {
      sess.attentionState = "running";
      sess.attentionSource = "lifecycle";
      sess.rawState = "resumed";
      this.syncSessionAttentionMetadata(sess);
      this.emitStatusIfChanged(sess);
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
    const sess = this.sessions.get(this.resolveSessionName(name));
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    const eol = enter ? (sess.info.isRealPty ? "\r" : process.platform === "win32" ? "\r\n" : "\n") : "";
    this.writeRaw(sess.info.name, `${text}${eol}`);
  }

  public resize(name: string, cols: number, rows: number): void {
    const sess = this.sessions.get(this.resolveSessionName(name));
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
    const sess = this.sessions.get(this.resolveSessionName(name));
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    sess.subscribers.add(sub);
    return () => {
      sess.subscribers.delete(sub);
    };
  }

  public async kill(name: string): Promise<void> {
    const resolved = this.resolveSessionName(name);
    const sess = this.sessions.get(resolved);
    if (!sess) return;
    this.clearPromptIdleTimer(sess);
    if (sess.evictTimer) {
      clearTimeout(sess.evictTimer);
      sess.evictTimer = null;
    }
    this.sessions.delete(resolved);
    this.emitRemovedOnce(sess);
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
