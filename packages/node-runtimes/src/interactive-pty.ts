import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { findExecutableOnPath, killProcessTree } from "./platform/process-tree.js";

const MAX_BUFFER_BYTES = 256 * 1024;

const STRIPPED_SECRET_ENV_KEYS = new Set([
  "NOUS_API_TOKEN",
  "NOUS_NODE_ENROLL_TOKEN",
  "FEISHU_APP_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "WEBHOOK_SECRET",
]);

const PYTHON_PTY_BRIDGE_SCRIPT = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios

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
stdin_open = True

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
        write_all(stdout_fd, rem)

while True:
    rfds = [master_fd]
    if stdin_open:
        rfds.append(stdin_fd)
    if has_ctrl:
        rfds.append(ctrl_fd)
    try:
        ready, _, _ = select.select(rfds, [], [], 0.2)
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
        write_all(stdout_fd, data)

    if stdin_fd in ready:
        data = os.read(stdin_fd, 4096)
        if not data:
            stdin_open = False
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
        code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
        sys.exit(code & 0xFF)

try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
    sys.exit(code & 0xFF)
except ChildProcessError:
    sys.exit(0)
`.trim();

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

interface ManagedPtySession {
  info: InteractivePtyInfo;
  child: ChildProcess;
  ctrlStream: Writable | null;
  buffer: string;
  subscribers: Set<InteractivePtySubscriber>;
  closePromise: Promise<void>;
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
 *   over FD 3), falling back cleanly to a piped child shell if Python is unavailable.
 * - On Windows: launches `pwsh`/`powershell`/`cmd.exe` cleanly with piped stdio and `taskkill /T /F` teardown.
 * - Keeps an in-memory scrollback ring buffer (256 KiB) for both REST `read()` and WebSocket late-join replay.
 */
export class InteractivePtyManager {
  private readonly sessions = new Map<string, ManagedPtySession>();

  public list(): InteractivePtyInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info }));
  }

  public has(name: string): boolean {
    return this.sessions.has(name);
  }

  public get(name: string): InteractivePtyInfo | null {
    const sess = this.sessions.get(name);
    return sess ? { ...sess.info } : null;
  }

  public start(opts: InteractivePtyStartOptions): InteractivePtyInfo {
    const name = opts.name.trim();
    if (!name) throw new Error("PTY terminal name is required");

    const existing = this.sessions.get(name);
    if (existing && existing.info.status === "running") {
      throw new Error(`PTY terminal "${name}" is already running`);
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
      buffer: "",
      subscribers: new Set(),
      closePromise,
    };

    const appendOutput = (chunkBuf: Buffer) => {
      const text = chunkBuf.toString("utf-8");
      if (!text) return;
      managed.buffer += text;
      if (Buffer.byteLength(managed.buffer, "utf-8") > MAX_BUFFER_BYTES) {
        managed.buffer = managed.buffer.slice(-MAX_BUFFER_BYTES);
      }
      for (const sub of managed.subscribers) {
        try {
          sub.onData(text);
        } catch {
          // ignore subscriber errors
        }
      }
    };

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);
    child.stdin?.on("error", () => undefined);

    child.once("error", (err) => {
      appendOutput(Buffer.from(`\r\n[pty error] ${err.message}\r\n`, "utf-8"));
    });

    child.once("close", (code) => {
      managed.info.status = "exited";
      managed.info.exitCode = code;
      for (const sub of managed.subscribers) {
        try {
          sub.onExit?.(code);
        } catch {
          // ignore
        }
      }
      resolveClosed();
    });

    this.sessions.set(name, managed);
    return { ...info };
  }

  public getHistory(name: string): string {
    const sess = this.sessions.get(name);
    if (!sess) throw new Error(`Unknown PTY terminal: ${name}`);
    return sess.buffer;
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
    this.sessions.delete(name);
    try {
      sess.ctrlStream?.end();
    } catch {
      // ignore
    }
    if (sess.info.status === "running" && sess.child.pid) {
      await killProcessTree(sess.child.pid, 1500);
    }
    await Promise.race([sess.closePromise, new Promise((r) => setTimeout(r, 2000))]);
  }

  public async dispose(): Promise<void> {
    const names = [...this.sessions.keys()];
    await Promise.allSettled(names.map((n) => this.kill(n)));
  }
}
