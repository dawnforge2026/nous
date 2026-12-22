import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import type {
  BrowserActionParams,
  BrowserInputEvent,
  BrowserLeaseRequest,
  BrowserSsoHealth,
  BrowserSsoProbeParams,
  BrowserStreamFrame,
  BrowserTabLease,
} from "@nous/protocol";
import { findExecutableOnPath, unwrapWindowsCommandShim } from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export interface BrowserCliExecutor {
  run(args: string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }>;
}

export interface BrowserBridgeOptions {
  binaryPath?: string;
  extraBinDirs?: string[];
  /** Root directory storing persistent Chrome profile folders (`<profilesDir>/<profileId>`). */
  profilesDir?: string;
  /** Optional CLI executor override for offline unit testing. */
  executor?: BrowserCliExecutor;
  /** Optional custom stream WebSocket factory (for offline tests). */
  createStreamSocket?: (url: string) => WebSocket;
}

interface InternalLease extends BrowserTabLease {
  label: string;
  allowedDomains: string[];
}

interface ActiveStream {
  profileId: string;
  ws: WebSocket;
  streamPort: number;
  framesForwarded: number;
  acksForwarded: number;
  onFrame: (frame: BrowserStreamFrame) => void;
  onClose?: () => void;
}

function sanitizeSessionToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return cleaned || "default";
}

function assertNonFlagArg(label: string, value: string): string {
  if (value.trimStart().startsWith("-")) {
    throw new Error(`Invalid browser ${label}: value must not start with "-"`);
  }
  return value;
}

function makeTabLabel(idx: number): string {
  // agent-browser labels must start with a letter and cannot match reserved t<N>/T<N>
  return `lease_${idx}_${randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

function unwrapAgentBrowserJson<T>(raw: string): T {
  const parsed = JSON.parse(raw) as { data?: T } & T;
  return (parsed && typeof parsed === "object" && "data" in parsed && parsed.data !== undefined
    ? parsed.data
    : parsed) as T;
}

/**
 * First-class Browser Engine bridge wrapping `vercel-labs/agent-browser`:
 * 1. **1 Profile = 1 Managed Chrome + Multi-Tab Lease Pool** (prevents SingletonLock conflicts)
 * 2. **Structured A11y / `--observe` / `--delta` actions** (zero CDP/A11y reimplementation)
 * 3. **End-to-End Real `ack` Stream Proxy** (server-side loopback WS without Origin header;
 *    NEVER fabricates synthetic `ack` — only forwards frontend canvas-drawn `ack`!)
 * 4. **Chinese IME / Clipboard `insertText`** via native `agent-browser keyboard inserttext`
 * 5. **SSO Cookie Health Probe** (`healthy | expired | error`)
 */
export class BrowserBridge {
  private readonly binaryPath: string | null;
  private readonly profilesDir: string;
  private readonly executor: BrowserCliExecutor;
  private readonly createStreamSocket: (url: string) => WebSocket;

  private readonly leases = new Map<string, InternalLease>();
  private readonly profileLeases = new Map<string, Set<string>>();
  private readonly profileLocks = new Map<string, Promise<void>>();
  private readonly streams = new Map<string, ActiveStream>();
  private tabCounter = 0;

  constructor(opts: BrowserBridgeOptions = {}) {
    this.binaryPath =
      opts.binaryPath ?? findExecutableOnPath("agent-browser", opts.extraBinDirs ?? []);
    this.profilesDir = resolve(opts.profilesDir ?? join(homedir(), ".nous", "browser-profiles"));
    this.createStreamSocket = opts.createStreamSocket ?? ((url) => new WebSocket(url));

    if (opts.executor) {
      this.executor = opts.executor;
    } else {
      this.executor = {
        run: async (args, extraEnv) => {
          const bin = this.binaryPath;
          if (!bin) {
            throw new Error(
              "agent-browser binary not found on PATH. Install agent-browser@0.45.1 or run `nous doctor`.",
            );
          }
          // Unwrap Windows npm/pnpm .cmd shims to `node <entry.js>` and strictly enforce `shell: false`
          // so URLs containing `&` or user inputs containing shell metacharacters never pass through cmd.exe.
          const resolved = unwrapWindowsCommandShim(bin, { rejectUnwrappedBatch: true });
          const res = await execFileAsync(resolved.command, [...resolved.argsPrefix, ...args], {
            timeout: 45_000,
            maxBuffer: 16 * 1024 * 1024,
            shell: false,
            env: { ...process.env, ...extraEnv },
          });
          return { stdout: res.stdout.trim(), stderr: res.stderr.trim() };
        },
      };
    }
  }

  public get isAvailable(): boolean {
    return Boolean(this.binaryPath);
  }

  public listLeases(profileId?: string): BrowserTabLease[] {
    const all = [...this.leases.values()];
    const filtered = profileId ? all.filter((l) => l.profileId === profileId) : all;
    return filtered.map(({ label: _l, allowedDomains: _d, ...pub }) => pub);
  }

  public getStreamStats(profileId: string): {
    active: boolean;
    streamPort?: number;
    framesForwarded: number;
    acksForwarded: number;
  } {
    const s = this.streams.get(profileId);
    if (!s) return { active: false, framesForwarded: 0, acksForwarded: 0 };
    return {
      active: true,
      streamPort: s.streamPort,
      framesForwarded: s.framesForwarded,
      acksForwarded: s.acksForwarded,
    };
  }

  /**
   * Acquires an isolated Tab lease inside a shared persistent Chrome profile.
   * Multiple concurrent sessions share ONE Chrome instance (no SingletonLock crash).
   */
  public async acquireTabLease(
    req: Omit<BrowserLeaseRequest, "allowedDomains"> & { allowedDomains?: string[] },
  ): Promise<BrowserTabLease> {
    const profileKey = sanitizeSessionToken(req.profileId);
    const startUrl = assertNonFlagArg("initialUrl", req.initialUrl ?? "about:blank");
    return this.withProfileLock(profileKey, async () => {
      const profileDir = join(this.profilesDir, profileKey);
      mkdirSync(profileDir, { recursive: true });

      const env = this.buildProfileEnv(req.allowedDomains);
      const existingSet = this.profileLeases.get(profileKey) ?? new Set<string>();
      const tabIndex = existingSet.size;
      this.tabCounter += 1;
      const label = makeTabLabel(this.tabCounter);
      const leaseId = `lease_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

      if (existingSet.size === 0) {
        // First lease initializes the shared Chrome instance for this persistent profile
        await this.runForProfile(profileKey, profileDir, ["open", "--", startUrl], env);
        // Open a labeled tab so every lease has a deterministic tab handle (safe to close individually)
        await this.runForProfile(
          profileKey,
          profileDir,
          ["tab", "new", "--label", label, "--", startUrl],
          env,
        );
      } else {
        await this.runForProfile(
          profileKey,
          profileDir,
          ["tab", "new", "--label", label, "--", startUrl],
          env,
        );
      }

      const lease: InternalLease = {
        leaseId,
        profileId: profileKey,
        sessionId: req.sessionId,
        tabIndex,
        url: startUrl,
        createdAt: Date.now(),
        label,
        allowedDomains: req.allowedDomains ?? [],
      };
      this.leases.set(leaseId, lease);
      existingSet.add(leaseId);
      this.profileLeases.set(profileKey, existingSet);

      const { label: _l, allowedDomains: _d, ...pub } = lease;
      return pub;
    });
  }

  /**
   * Executes a structured `agent-browser` action strictly on the leased tab.
   */
  public async executeAction(
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
  ): Promise<{
    leaseId: string;
    action: BrowserActionParams["action"];
    output: string;
  }> {
    const observe = params.observe ?? true;
    const delta = params.delta ?? false;
    const lease = this.leases.get(params.leaseId);
    if (!lease) {
      throw new Error(`Unknown or released browser tab lease: ${params.leaseId}`);
    }
    const profileDir = join(this.profilesDir, lease.profileId);
    const env = this.buildProfileEnv(lease.allowedDomains);

    return this.withProfileLock(lease.profileId, async () => {
      // Focus this lease's dedicated tab before acting
      await this.runForProfile(lease.profileId, profileDir, ["tab", lease.label], env);

      let args: string[];
      switch (params.action) {
        case "open": {
          if (!params.target) throw new Error("browser.action open requires `target` URL");
          const safeUrl = assertNonFlagArg("open target URL", params.target);
          args = observe ? ["--observe", "open", "--", safeUrl] : ["open", "--", safeUrl];
          lease.url = safeUrl;
          break;
        }
        case "snapshot": {
          args = ["snapshot", "-i"];
          if (delta) args.push("--delta");
          break;
        }
        case "click": {
          if (!params.target) throw new Error("browser.action click requires `target` ref/selector");
          const safeTarget = assertNonFlagArg("click target", params.target);
          args = observe ? ["--observe", "click", "--", safeTarget] : ["click", "--", safeTarget];
          break;
        }
        case "fill": {
          if (!params.target) throw new Error("browser.action fill requires `target` ref/selector");
          const safeTarget = assertNonFlagArg("fill target", params.target);
          args = observe
            ? ["--observe", "fill", safeTarget, "--", params.value ?? ""]
            : ["fill", safeTarget, "--", params.value ?? ""];
          break;
        }
        case "get_text": {
          if (!params.target) throw new Error("browser.action get_text requires `target` selector");
          const safeTarget = assertNonFlagArg("get_text target", params.target);
          args = ["get", "text", safeTarget];
          break;
        }
        case "errors": {
          args = ["errors"];
          break;
        }
        case "insert_text": {
          args = ["keyboard", "inserttext", "--", params.value ?? ""];
          break;
        }
        case "screenshot": {
          args = ["screenshot", "--json"];
          break;
        }
      }

      const { stdout } = await this.runForProfile(lease.profileId, profileDir, args, env);
      return { leaseId: lease.leaseId, action: params.action, output: stdout };
    });
  }

  /**
   * Releases a single Tab lease (closing ONLY that tab; keeps host browser alive for sibling leases).
   */
  public async releaseTabLease(leaseId: string, closeProfileIfLast = false): Promise<boolean> {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;

    return this.withProfileLock(lease.profileId, async () => {
      const profileDir = join(this.profilesDir, lease.profileId);
      const env = this.buildProfileEnv(lease.allowedDomains);

      this.leases.delete(leaseId);
      const set = this.profileLeases.get(lease.profileId);
      set?.delete(leaseId);

      await this.runForProfile(lease.profileId, profileDir, ["tab", "close", lease.label], env).catch(
        () => undefined,
      );

      if (closeProfileIfLast && (!set || set.size === 0)) {
        this.profileLeases.delete(lease.profileId);
        await this.stopStream(lease.profileId);
        await this.runForProfile(lease.profileId, profileDir, ["close"], env).catch(() => undefined);
      }
      return true;
    });
  }

  /**
   * Lightweight SSO health check on a persistent profile: opens a temporary probe tab,
   * focuses it strictly inside `withProfileLock`, inspects URL/selector, and releases it cleanly.
   */
  public async probeSsoHealth(params: BrowserSsoProbeParams): Promise<BrowserSsoHealth> {
    const profileKey = sanitizeSessionToken(params.profileId);
    const checkedAt = Date.now();

    try {
      const lease = await this.acquireTabLease({
        profileId: profileKey,
        sessionId: `sso_probe_${checkedAt}`,
        initialUrl: params.checkUrl,
        allowedDomains: [],
      });
      const internalLease = this.leases.get(lease.leaseId);

      try {
        const profileDir = join(this.profilesDir, profileKey);
        return await this.withProfileLock(profileKey, async () => {
          if (internalLease) {
            await this.runForProfile(profileKey, profileDir, ["tab", internalLease.label]);
          }
          const urlRes = await this.runForProfile(profileKey, profileDir, ["get", "url"]);
          const currentUrl = urlRes.stdout.trim();
          const lowerUrl = currentUrl.toLowerCase();
          const pattern = params.loginUrlPattern.toLowerCase();

          if (pattern && lowerUrl.includes(pattern)) {
            return {
              profileId: profileKey,
              status: "expired",
              currentUrl,
              checkedAt,
              detail: `Redirected to login URL matching "${params.loginUrlPattern}". Takeover required.`,
            };
          }

          if (params.expectedSelector) {
            const safeSelector = assertNonFlagArg("expectedSelector", params.expectedSelector);
            const textRes = await this.runForProfile(profileKey, profileDir, [
              "get",
              "text",
              safeSelector,
            ]).catch(() => null);
            if (!textRes || !textRes.stdout.trim()) {
              return {
                profileId: profileKey,
                status: "expired",
                currentUrl,
                checkedAt,
                detail: `Expected authenticated selector "${params.expectedSelector}" not present.`,
              };
            }
          }

          return {
            profileId: profileKey,
            status: "healthy",
            currentUrl,
            checkedAt,
          };
        });
      } finally {
        await this.releaseTabLease(lease.leaseId, false);
      }
    } catch (err) {
      return {
        profileId: profileKey,
        status: "error",
        checkedAt,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Starts a live `agent-browser stream` bridge for a profile using `pacing=ack`.
   * STRICT: Does NOT auto-ack frames! Caller MUST call `forwardStreamAck(profileId, seq)`
   * only after the remote browser `<canvas>` has drawn frame `seq`.
   */
  public async startStream(opts: {
    profileId: string;
    maxFps?: number;
    onFrame: (frame: BrowserStreamFrame) => void;
    onClose?: () => void;
  }): Promise<{ profileId: string; streamPort: number }> {
    const profileKey = sanitizeSessionToken(opts.profileId);
    const maxFps = Math.max(1, Math.min(30, opts.maxFps ?? 15));

    await this.stopStream(profileKey);

    const profileDir = join(this.profilesDir, profileKey);
    mkdirSync(profileDir, { recursive: true });

    let status = await this.getStreamStatus(profileKey, profileDir);
    if (!status.enabled || !status.port) {
      await this.runForProfile(profileKey, profileDir, ["stream", "enable"]);
      status = await this.getStreamStatus(profileKey, profileDir);
    }
    if (!status.port) {
      throw new Error(`agent-browser stream failed to report port for profile ${profileKey}`);
    }

    const streamPort = status.port;
    const wsUrl = `ws://127.0.0.1:${streamPort}/?pacing=ack&maxFps=${maxFps}`;
    const ws = this.createStreamSocket(wsUrl);

    const active: ActiveStream = {
      profileId: profileKey,
      ws,
      streamPort,
      framesForwarded: 0,
      acksForwarded: 0,
      onFrame: opts.onFrame,
      onClose: opts.onClose,
    };

    // Attach message & close listeners BEFORE awaiting open so an immediate frame 1 is never missed
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          type?: string;
          seq?: number;
          data?: string;
          metadata?: { deviceWidth?: number; deviceHeight?: number };
        };
        if (msg.type === "frame" && typeof msg.seq === "number" && typeof msg.data === "string") {
          active.framesForwarded += 1;
          active.onFrame({
            type: "frame",
            profileId: profileKey,
            seq: msg.seq,
            data: msg.data,
            mimeType: "image/jpeg",
            metadata: {
              deviceWidth: msg.metadata?.deviceWidth ?? 1280,
              deviceHeight: msg.metadata?.deviceHeight ?? 720,
              timestampMs: Date.now(),
            },
          });
        }
      } catch {
        // ignore malformed control frame
      }
    });

    ws.on("close", () => {
      if (this.streams.get(profileKey) === active) {
        this.streams.delete(profileKey);
      }
      active.onClose?.();
    });

    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error(`Timeout connecting to ${wsUrl}`)), 8000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolveOpen();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        rejectOpen(err);
      });
    });

    this.streams.set(profileKey, active);

    return { profileId: profileKey, streamPort };
  }

  /**
   * Forwards a REAL end-to-end `ack` generated by the remote Web `<canvas>` after painting frame `seq`.
   */
  public forwardStreamAck(profileId: string, seq: number): boolean {
    const profileKey = sanitizeSessionToken(profileId);
    const active = this.streams.get(profileKey);
    if (!active || active.ws.readyState !== WebSocket.OPEN) return false;
    active.ws.send(JSON.stringify({ type: "ack", seq }));
    active.acksForwarded += 1;
    return true;
  }

  /**
   * Routes interactive mouse/keyboard/touch events over stream WS, and Chinese IME / clipboard
   * `insert_text` through native `agent-browser keyboard inserttext`.
   */
  public async forwardStreamInput(profileId: string, event: BrowserInputEvent): Promise<boolean> {
    const profileKey = sanitizeSessionToken(profileId);

    if (event.type === "insert_text") {
      const profileDir = join(this.profilesDir, profileKey);
      await this.runForProfile(profileKey, profileDir, ["keyboard", "inserttext", "--", event.text]);
      return true;
    }

    const active = this.streams.get(profileKey);
    if (!active || active.ws.readyState !== WebSocket.OPEN) return false;
    active.ws.send(JSON.stringify(event));
    return true;
  }

  public async stopStream(profileId: string): Promise<void> {
    const profileKey = sanitizeSessionToken(profileId);
    const active = this.streams.get(profileKey);
    if (!active) return;
    this.streams.delete(profileKey);
    active.ws.close();
  }

  public async dispose(): Promise<void> {
    for (const profileId of [...this.streams.keys()]) {
      await this.stopStream(profileId);
    }
    const profileIds = [...this.profileLeases.keys()];
    this.leases.clear();
    this.profileLeases.clear();
    for (const profileId of profileIds) {
      const profileDir = join(this.profilesDir, profileId);
      await this.runForProfile(profileId, profileDir, ["close"]).catch(() => undefined);
    }
  }

  private async getStreamStatus(
    profileKey: string,
    profileDir: string,
  ): Promise<{ enabled?: boolean; port?: number }> {
    const { stdout } = await this.runForProfile(profileKey, profileDir, ["stream", "status", "--json"]);
    return unwrapAgentBrowserJson<{ enabled?: boolean; port?: number }>(stdout);
  }

  private buildProfileEnv(allowedDomains?: string[]): NodeJS.ProcessEnv {
    if (allowedDomains && allowedDomains.length > 0) {
      return { AGENT_BROWSER_ALLOWED_DOMAINS: allowedDomains.join(",") };
    }
    return {};
  }

  private async runForProfile(
    profileKey: string,
    profileDir: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
  ): Promise<{ stdout: string; stderr: string }> {
    return this.executor.run(["--session", profileKey, "--profile", profileDir, ...args], env);
  }

  private async withProfileLock<T>(profileKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(profileKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    this.profileLocks.set(profileKey, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
