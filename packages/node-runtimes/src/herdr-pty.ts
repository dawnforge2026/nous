import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findExecutableOnPath, sanitizeSubprocessEnv } from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export interface HerdrTerminalInfo {
  address: string;
  name?: string;
  agent?: string;
  cwd?: string;
  state?: string;
  status?: string;
  turn?: number;
}

export interface HerdrPtyOptions {
  binaryPath?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Thin bridge over Apache-2.0 `herdr-core` (`hc`) for persistent project terminals
 * (Dev Servers, interactive shells, long builds) that survive Node Agent restarts.
 */
export class HerdrPtyRuntime {
  private readonly bin: string;
  private readonly env: Record<string, string | undefined>;

  constructor(opts: HerdrPtyOptions = {}) {
    this.bin = opts.binaryPath ?? findExecutableOnPath("hc") ?? findExecutableOnPath("herdr-core") ?? "hc";
    this.env = opts.env ?? {};
  }

  private async runHc(args: string[], timeoutMs = 15_000): Promise<string> {
    const { stdout } = await execFileAsync(this.bin, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: sanitizeSubprocessEnv(process.env, this.env),
    });
    return stdout.trim();
  }

  public async version(): Promise<string> {
    return this.runHc(["--version"]);
  }

  public async runBackground(params: {
    name?: string;
    cwd?: string;
    keep?: boolean;
    command: string[];
  }): Promise<HerdrTerminalInfo> {
    const args = ["run", "--bg"];
    if (params.name) args.push("--name", params.name);
    if (params.cwd) args.push("--cwd", params.cwd);
    if (params.keep) args.push("--keep");
    args.push("--", ...params.command);
    const out = await this.runHc(args);
    return JSON.parse(out) as HerdrTerminalInfo;
  }

  public async list(): Promise<HerdrTerminalInfo[]> {
    const out = await this.runHc(["ls", "--json"]);
    if (!out) return [];
    const parsed = JSON.parse(out) as
      | HerdrTerminalInfo[]
      | { terminals?: HerdrTerminalInfo[] };
    const rawList = Array.isArray(parsed) ? parsed : (parsed.terminals ?? []);
    return rawList.map((entry) => ({
      ...entry,
      ...(entry.turn !== undefined && Number.isFinite(Number(entry.turn))
        ? { turn: Math.trunc(Number(entry.turn)) }
        : {}),
    }));
  }

  public async read(target: string, lines = 100): Promise<string> {
    return this.runHc(["read", "--lines", String(lines), "--", target]);
  }

  public async send(target: string, text: string): Promise<void> {
    await this.runHc(["send", "--", target, text]);
  }

  public async kill(target: string): Promise<void> {
    await this.runHc(["kill", "--", target]);
  }

  public async restartServer(): Promise<string> {
    return this.runHc(["server", "restart"]);
  }

  public async stopServer(): Promise<void> {
    await this.runHc(["server", "stop"]).catch(() => undefined);
  }
}
