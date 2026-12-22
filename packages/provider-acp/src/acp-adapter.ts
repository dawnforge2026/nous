import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  killProcessTree,
  prepareSandboxedCommand,
  type SandboxSpec,
} from "@nous/node-runtimes";
import type {
  ApprovalDecision,
  CanonicalTurnEvent,
  EffortLevel,
  McpServerConfig,
  ProviderCapabilities,
} from "@nous/protocol";
import { sanitizeAgentEnv } from "./env-sanitizer.js";

export interface AcpServerLaunchConfig {
  id: string;
  command: string;
  args?: string[];
  allowlistEnvKeys?: string[];
  extraEnv?: Record<string, string>;
  /** Provider-specific writable state/auth dirs merged when explicit OS sandboxing (`useSandbox: true`) is enabled. */
  sandboxAllowWriteDirs?: string[];
  /** Codex cold-start takes 10-15s; Phase 0 locked default >= 35s. */
  initializeTimeoutMs?: number;
  /** Idle timeout before a warm pooled ACP child process is evicted (default 5 min). */
  idleTimeoutMs?: number;
  /** Maximum simultaneous warm processes per adapter (default 8). */
  maxWarmProcesses?: number;
}

export interface AcpApprovalPrompt {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpRunTurnOptions {
  runId?: string;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  effort?: EffortLevel;
  nativeSessionRef?: string;
  sandbox?: SandboxSpec | null;
  mcpServers?: McpServerConfig[];
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  signal?: AbortSignal;
}

export interface AcpUsageMetrics {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export interface AcpTurnResult {
  stopReason: string;
  finalText: string;
  sessionId: string;
  capabilities: ProviderCapabilities;
  /** PID of the ACP child process that executed this turn (verifies warm-pool reuse). */
  pid?: number;
  /** True when `nativeSessionRef` was reused/resumed without creating a blank session. */
  resumed: boolean;
  usage?: AcpUsageMetrics;
}

export interface AcpSteerResult {
  delivered: boolean;
  mode: "native_steer" | "prompt_followup" | "not_running";
}

interface ActiveTurnContext {
  runId: string;
  sessionId: string;
  onEvent: (event: CanonicalTurnEvent) => void;
  onApprovalRequest?: (req: AcpApprovalPrompt) => Promise<ApprovalDecision>;
  textChunks: string[];
  toolStartTimes: Map<string, number>;
  lastUsageUpdate: AcpUsageMetrics | null;
  queuedSteers: string[];
}

interface WarmProcessEntry {
  key: string;
  cwd: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  pid?: number;
  childClosed: Promise<void>;
  cleanupSandbox: () => void;
  conn: acp.ClientConnection;
  capabilities: ProviderCapabilities;
  supportsNativeSystemPrompt: boolean;
  supportsSessionResumeMethod: boolean;
  supportsSessionLoadMethod: boolean;
  stderrBuf: string;
  knownSessions: Set<string>;
  sessionConfigOptions: Map<string, acp.SessionConfigOption[]>;
  appliedOptions: Map<string, { model?: string; effort?: string }>;
  systemPromptAppliedSessions: Set<string>;
  activeTurnsBySession: Map<string, ActiveTurnContext>;
  inFlightCount: number;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
  alive: boolean;
  /** True when marked unhealthy/draining while other concurrent turns are still in flight. */
  draining: boolean;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  supportsSteer: false,
  supportsEffort: false,
  supportsNativeResume: false,
  supportsToolInterception: true,
  supportsNativeRollback: false,
  supportsMcpOverAcp: false,
};

export function extractHonestCapabilities(init: acp.InitializeResponse): ProviderCapabilities {
  const caps = init.agentCapabilities as Record<string, unknown> | undefined;
  const meta = (init as Record<string, unknown>)._meta as Record<string, unknown> | undefined;
  const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
  const mcpCaps = caps?.mcpCapabilities as Record<string, unknown> | undefined;
  const steeringMeta = meta?.steering as { supported?: boolean } | undefined;

  return {
    supportsSteer: Boolean(steeringMeta?.supported || sessCaps?.steer),
    supportsEffort: Boolean(
      sessCaps?.options || sessCaps?.configOptions || meta?.supportsConfigOptions,
    ),
    supportsNativeResume: Boolean(caps?.loadSession || sessCaps?.resume),
    supportsToolInterception: true, // Standard ACP client handles session/request_permission
    supportsNativeRollback: Boolean(sessCaps?.rewind || meta?.sessionRewind),
    supportsMcpOverAcp: Boolean(mcpCaps?.acp || mcpCaps?.http),
  };
}

function mapDecisionToAcpOption(
  decision: ApprovalDecision,
  options: Array<{ optionId: string; name: string; kind: string }>,
): string {
  if (decision === "allow_session") {
    return (
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  if (decision === "allow_once") {
    return (
      options.find((o) => o.kind === "allow_once")?.optionId ??
      options.find((o) => o.kind === "allow_always")?.optionId ??
      options[0]?.optionId ??
      "allow_once"
    );
  }
  return (
    options.find((o) => o.kind === "reject_once")?.optionId ??
    options.find((o) => o.kind === "reject_always")?.optionId ??
    options[options.length - 1]?.optionId ??
    "reject_once"
  );
}

function toAcpMcpServers(mcpServers: McpServerConfig[] | undefined): acp.McpServer[] {
  const out: acp.McpServer[] = [];
  for (const srv of mcpServers ?? []) {
    if (srv.type === "http") {
      out.push({
        type: "http",
        name: srv.name,
        url: srv.url,
        headers: srv.headers.map((h) => ({ name: h.name, value: h.value })),
      });
    } else {
      out.push({
        name: srv.name,
        command: srv.command,
        args: srv.args,
        env: srv.env.map((e) => ({ name: e.name, value: e.value })),
      });
    }
  }
  return out;
}

function computePoolKey(providerId: string, cwd: string, sandbox: SandboxSpec | null | undefined): string {
  const normCwd = resolve(cwd);
  const sandboxSig = sandbox
    ? JSON.stringify({
        allowWriteDirs: [...sandbox.allowWriteDirs].map((d) => resolve(d)).sort(),
        denyReadDirs: [...(sandbox.denyReadDirs ?? [])].map((d) => resolve(d)).sort(),
        denyWriteDirs: [...(sandbox.denyWriteDirs ?? [])].map((d) => resolve(d)).sort(),
        allowedDomains: [...(sandbox.allowedDomains ?? [])].sort(),
      })
    : "unsandboxed";
  const digest = createHash("sha256")
    .update(`${providerId}\0${normCwd}\0${sandboxSig}`)
    .digest("hex")
    .slice(0, 16);
  return `${providerId}:${digest}`;
}

function parseUsageObject(raw: unknown): AcpUsageMetrics | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const inputRaw =
    typeof u.inputTokens === "number"
      ? u.inputTokens
      : typeof u.input_tokens === "number"
        ? u.input_tokens
        : typeof u.used === "number"
          ? u.used
          : null;
  const outputRaw =
    typeof u.outputTokens === "number"
      ? u.outputTokens
      : typeof u.output_tokens === "number"
        ? u.output_tokens
        : null;
  const cachedRaw =
    typeof u.cachedReadTokens === "number"
      ? u.cachedReadTokens
      : typeof u.cachedTokens === "number"
        ? u.cachedTokens
        : typeof u.cached_read_tokens === "number"
          ? u.cached_read_tokens
          : typeof u.cached_tokens === "number"
            ? u.cached_tokens
            : 0;

  if (inputRaw === null && outputRaw === null) return null;
  return {
    inputTokens: Math.max(0, Math.trunc(inputRaw ?? 0)),
    cachedTokens: Math.max(0, Math.trunc(cachedRaw)),
    outputTokens: Math.max(0, Math.trunc(outputRaw ?? 0)),
  };
}

function extractTurnUsage(
  promptRes: acp.PromptResponse,
  lastUsageUpdate: AcpUsageMetrics | null,
): AcpUsageMetrics | null {
  const asAny = promptRes as Record<string, unknown>;
  const direct = parseUsageObject(asAny.usage);
  if (direct) return direct;
  const meta = asAny._meta as Record<string, unknown> | undefined;
  const metaUsage = parseUsageObject(meta?.usage ?? meta);
  if (metaUsage) return metaUsage;
  return lastUsageUpdate;
}

/**
 * Unified ACP-First Provider Adapter (`@agentclientprotocol/sdk@2.15.0`).
 * Drives `agy acp`, `codex-acp`, `claude-agent-acp`, and any standards-compliant ACP server.
 *
 * Features:
 * - Warm process pool keyed by `(providerId, cwd, sandboxKey)` with idle eviction & clean teardown.
 * - Full `systemPrompt` delivery (native `sessionCapabilities.systemPrompt` or first-turn fallback).
 * - Native session resume (`session/resume` / `session/load` / warm in-process reuse).
 * - `model` and `effort` delivery via ACP `session/set_config_option`.
 * - Usage metric extraction (`PromptResponse.usage`, `_meta.usage`, and `usage_update`) -> `usage` event.
 * - Live mid-turn `steer(runId, text)` (native `session/steer` or queued prompt follow-up).
 */
export class AcpProviderAdapter {
  private readonly initTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxWarmProcesses: number;
  private readonly pool = new Map<string, WarmProcessEntry>();
  private readonly drainingEntries = new Set<WarmProcessEntry>();
  private readonly pendingSpawns = new Map<
    string,
    {
      promise: Promise<WarmProcessEntry>;
      abortController: AbortController;
      waiters: Set<symbol>;
    }
  >();
  private readonly activeRuns = new Map<
    string,
    { entry: WarmProcessEntry; sessionId: string; turn: ActiveTurnContext }
  >();

  constructor(private readonly config: AcpServerLaunchConfig) {
    this.initTimeoutMs = config.initializeTimeoutMs ?? 35_000;
    this.idleTimeoutMs = config.idleTimeoutMs ?? 300_000;
    this.maxWarmProcesses = config.maxWarmProcesses ?? 8;
  }

  public get id(): string {
    return this.config.id;
  }

  public get sandboxAllowWriteDirs(): string[] {
    return [...(this.config.sandboxAllowWriteDirs ?? [])];
  }

  public get warmProcessCount(): number {
    return this.pool.size;
  }

  /**
   * Steers an in-flight ACP turn identified by `runId`.
   * Uses native ACP `session/steer` notification when advertised, otherwise queues
   * an immediate same-turn follow-up prompt so no steering instruction is lost.
   */
  public async steer(runId: string, text: string): Promise<AcpSteerResult> {
    const active = this.activeRuns.get(runId);
    if (!active || !active.entry.alive) {
      return { delivered: false, mode: "not_running" };
    }
    if (active.entry.capabilities.supportsSteer) {
      await active.entry.conn.agent.notify("session/steer", {
        sessionId: active.sessionId,
        prompt: [{ type: "text", text }],
        text,
      });
      return { delivered: true, mode: "native_steer" };
    }
    active.turn.queuedSteers.push(text);
    return { delivered: true, mode: "prompt_followup" };
  }

  /**
   * Shuts down all warm pooled and draining ACP processes cleanly and waits for child exit handles
   * (prevents Windows `EBUSY` directory locks on teardown).
   */
  public async dispose(): Promise<void> {
    for (const pending of this.pendingSpawns.values()) {
      pending.waiters.clear();
      pending.abortController.abort();
    }
    const entries = [...this.pool.entries()];
    const draining = [...this.drainingEntries];
    this.pool.clear();
    this.drainingEntries.clear();
    this.activeRuns.clear();
    await Promise.allSettled([
      ...entries.map(([key, entry]) => this.evictProcess(key, entry)),
      ...draining.map((entry) => this.evictProcess(entry.key, entry)),
    ]);
  }

  /**
   * Evict idle warm ACP processes whose cwd lies within `targetPath` (critical on Windows
   * so `git worktree remove` does not fail with EBUSY due to an open cwd handle).
   */
  public async evictIdleWorkersForPath(targetPath: string): Promise<void> {
    const normTarget = resolve(targetPath);
    const matching: Array<[string, WarmProcessEntry]> = [];
    for (const [key, entry] of this.pool.entries()) {
      if (entry.inFlightCount > 0) continue;
      const rel = relative(normTarget, entry.cwd);
      const isInside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      if (isInside) {
        matching.push([key, entry]);
      }
    }
    await Promise.allSettled(matching.map(([key, entry]) => this.evictProcess(key, entry)));
  }

  public async runTurn(opts: AcpRunTurnOptions): Promise<AcpTurnResult> {
    if (opts.signal?.aborted) {
      return {
        stopReason: "cancelled",
        finalText: "",
        sessionId: opts.nativeSessionRef ?? "",
        capabilities: { ...DEFAULT_CAPABILITIES },
        resumed: false,
      };
    }

    const poolKey = computePoolKey(this.config.id, opts.cwd, opts.sandbox);
    const entry = await this.acquireWarmProcess(poolKey, opts);
    if (opts.signal?.aborted) {
      return {
        stopReason: "cancelled",
        finalText: "",
        sessionId: opts.nativeSessionRef ?? "",
        capabilities: entry.capabilities,
        pid: entry.pid,
        resumed: false,
      };
    }
    entry.inFlightCount++;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    const runId = opts.runId ?? `run_${randomUUID().slice(0, 12)}`;
    let sessionId = "";
    let turnFailedTransport = false;

    try {
      const mcpServers = toAcpMcpServers(opts.mcpServers);
      const { sessionId: resolvedSessionId, resumed } = await this.resolveOrCreateSession(
        entry,
        opts,
        mcpServers,
      );
      sessionId = resolvedSessionId;

      if (opts.signal?.aborted) {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
        };
      }

      // Apply model & effort config options if requested and changed
      await this.applySessionConfigOptions(entry, sessionId, opts.model, opts.effort, opts.signal);

      if (opts.signal?.aborted) {
        return {
          stopReason: "cancelled",
          finalText: "",
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
        };
      }

      // Prepare prompt text: if agent lacks native systemPrompt support, prepend once on first turn
      let effectivePrompt = opts.prompt;
      if (
        opts.systemPrompt?.trim() &&
        !resumed &&
        !entry.systemPromptAppliedSessions.has(sessionId)
      ) {
        effectivePrompt = `<system_instructions>\n${opts.systemPrompt.trim()}\n</system_instructions>\n\n${opts.prompt}`;
        entry.systemPromptAppliedSessions.add(sessionId);
      }

      const turnCtx: ActiveTurnContext = {
        runId,
        sessionId,
        onEvent: opts.onEvent,
        onApprovalRequest: opts.onApprovalRequest,
        textChunks: [],
        toolStartTimes: new Map(),
        lastUsageUpdate: null,
        queuedSteers: [],
      };

      entry.activeTurnsBySession.set(sessionId, turnCtx);
      this.activeRuns.set(runId, { entry, sessionId, turn: turnCtx });

      let cancelGraceTimer: NodeJS.Timeout | null = null;
      let cancelForceReject: ((err: Error) => void) | null = null;
      const cancelGracePromise = new Promise<never>((_, reject) => {
        cancelForceReject = reject;
      });
      // Prevent unhandled rejection if prompt finishes before grace timer
      cancelGracePromise.catch(() => undefined);

      const onAbort = () => {
        void entry.conn.agent
          .notify(acp.methods.agent.session.cancel, { sessionId })
          .catch(() => undefined);
        if (!cancelGraceTimer) {
          cancelGraceTimer = setTimeout(() => {
            turnFailedTransport = true;
            cancelForceReject?.(
              new Error(`ACP cancel grace timeout for ${this.config.id} (session ${sessionId})`),
            );
          }, 2500);
          cancelGraceTimer.unref?.();
        }
      };
      if (opts.signal?.aborted) {
        onAbort();
      } else {
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      }

      try {
        let promptRes = await Promise.race([
          entry.conn.agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: effectivePrompt }],
          }),
          cancelGracePromise,
        ]);

        // Drain any non-native queued steers seamlessly before finishing the turn
        while (
          turnCtx.queuedSteers.length > 0 &&
          promptRes.stopReason !== "cancelled" &&
          !opts.signal?.aborted
        ) {
          const nextSteer = turnCtx.queuedSteers.shift()!;
          promptRes = await Promise.race([
            entry.conn.agent.request(acp.methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: "text", text: nextSteer }],
            }),
            cancelGracePromise,
          ]);
        }

        const usage = extractTurnUsage(promptRes, turnCtx.lastUsageUpdate) ?? undefined;
        if (usage) {
          opts.onEvent({
            type: "usage",
            inputTokens: usage.inputTokens,
            cachedTokens: usage.cachedTokens,
            outputTokens: usage.outputTokens,
          });
        }

        const finalText = turnCtx.textChunks.join("");
        opts.onEvent({
          type: "done",
          finalText,
          nativeSessionRef: sessionId,
        });

        return {
          stopReason: promptRes.stopReason,
          finalText,
          sessionId,
          capabilities: entry.capabilities,
          pid: entry.pid,
          resumed,
          usage,
        };
      } catch (err) {
        if (opts.signal?.aborted && turnFailedTransport) {
          const finalText = turnCtx.textChunks.join("");
          return {
            stopReason: "cancelled",
            finalText,
            sessionId,
            capabilities: entry.capabilities,
            pid: entry.pid,
            resumed,
          };
        }
        if (entry.conn.signal.aborted || entry.child.exitCode !== null || entry.child.signalCode !== null) {
          turnFailedTransport = true;
        }
        throw err;
      } finally {
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        entry.activeTurnsBySession.delete(sessionId);
        this.activeRuns.delete(runId);
      }
    } catch (err) {
      turnFailedTransport = true;
      throw err;
    } finally {
      entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
      entry.lastUsedAt = Date.now();
      const processDead =
        !entry.alive ||
        entry.conn.signal.aborted ||
        entry.child.exitCode !== null ||
        entry.child.signalCode !== null;

      if (processDead) {
        await this.evictProcess(poolKey, entry);
      } else if (turnFailedTransport || entry.draining) {
        // Detach from pool so new turns spawn a clean process, but NEVER kill the child
        // while sibling concurrent sessions are still running on this warm process.
        entry.draining = true;
        if (this.pool.get(poolKey) === entry) {
          this.pool.delete(poolKey);
        }
        this.drainingEntries.add(entry);
        if (entry.inFlightCount === 0) {
          await this.evictProcess(poolKey, entry);
        }
      } else if (entry.inFlightCount === 0) {
        entry.idleTimer = setTimeout(() => {
          if (entry.inFlightCount === 0) {
            void this.evictProcess(poolKey, entry);
          }
        }, this.idleTimeoutMs);
        entry.idleTimer.unref?.();
      }
    }
  }

  private async acquireWarmProcess(
    poolKey: string,
    opts: AcpRunTurnOptions,
  ): Promise<WarmProcessEntry> {
    const existing = this.pool.get(poolKey);
    if (
      existing &&
      !existing.draining &&
      existing.alive &&
      existing.child.exitCode === null &&
      existing.child.signalCode === null &&
      !existing.conn.signal.aborted
    ) {
      return existing;
    }
    if (existing) {
      if (existing.draining && existing.inFlightCount > 0) {
        this.pool.delete(poolKey);
        this.drainingEntries.add(existing);
      } else {
        await this.evictProcess(poolKey, existing);
      }
    }

    if (opts.signal?.aborted) {
      throw new Error(`ACP turn aborted before initialize for ${this.config.id}`);
    }

    let pending = this.pendingSpawns.get(poolKey);
    if (!pending) {
      const abortController = new AbortController();
      const waiters = new Set<symbol>();
      const record = {
        promise: null as unknown as Promise<WarmProcessEntry>,
        abortController,
        waiters,
      };
      record.promise = this.spawnWarmProcess(
        poolKey,
        opts.cwd,
        opts.sandbox,
        abortController.signal,
      ).finally(() => {
        if (this.pendingSpawns.get(poolKey) === record) {
          this.pendingSpawns.delete(poolKey);
        }
      });
      // Prevent unhandled rejection when last waiter aborts and spawn rejects asynchronously
      record.promise.catch(() => undefined);
      this.pendingSpawns.set(poolKey, record);
      pending = record;
    }

    const waiterId = Symbol("acp-spawn-waiter");
    pending.waiters.add(waiterId);

    if (!opts.signal) {
      try {
        return await pending.promise;
      } finally {
        pending.waiters.delete(waiterId);
      }
    }

    const callerSignal = opts.signal;
    let onCallerAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        pending.promise,
        new Promise<never>((_, reject) => {
          onCallerAbort = () => {
            pending!.waiters.delete(waiterId);
            // Only abort the shared initializing child when NO other concurrent caller is waiting
            if (pending!.waiters.size === 0) {
              pending!.abortController.abort();
            }
            reject(new Error(`ACP turn aborted during initialize for ${this.config.id}`));
          };
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          }
        }),
      ]);
    } finally {
      pending.waiters.delete(waiterId);
      if (onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  private async spawnWarmProcess(
    poolKey: string,
    cwd: string,
    sandbox: SandboxSpec | null | undefined,
    spawnAbortSignal: AbortSignal,
  ): Promise<WarmProcessEntry> {
    // Enforce max warm pool size by evicting oldest idle entry
    if (this.pool.size >= this.maxWarmProcesses) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.pool.entries()) {
        if (v.inFlightCount === 0 && v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        const victim = this.pool.get(oldestKey);
        if (victim) await this.evictProcess(oldestKey, victim);
      }
    }

    const cleanEnv = sanitizeAgentEnv(process.env, {
      allowlistKeys: this.config.allowlistEnvKeys,
      extraEnv: { NO_BROWSER: "1", ...this.config.extraEnv },
    });

    const prepared = sandbox
      ? prepareSandboxedCommand(this.config.command, this.config.args ?? [], sandbox)
      : {
          executable: this.config.command,
          args: this.config.args ?? [],
          cleanup: () => undefined,
          sandboxed: false,
        };

    const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
      prepared.executable,
      prepared.args,
      {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      },
    );

    const childClosed = new Promise<void>((resolveClosed) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveClosed();
      } else {
        child.once("close", () => resolveClosed());
      }
    });

    const entry: WarmProcessEntry = {
      key: poolKey,
      cwd: resolve(cwd),
      child,
      pid: child.pid,
      childClosed,
      cleanupSandbox: prepared.cleanup,
      conn: null as unknown as acp.ClientConnection,
      capabilities: { ...DEFAULT_CAPABILITIES },
      supportsNativeSystemPrompt: false,
      supportsSessionResumeMethod: false,
      supportsSessionLoadMethod: false,
      stderrBuf: "",
      knownSessions: new Set(),
      sessionConfigOptions: new Map(),
      appliedOptions: new Map(),
      systemPromptAppliedSessions: new Set(),
      activeTurnsBySession: new Map(),
      inFlightCount: 0,
      idleTimer: null,
      lastUsedAt: Date.now(),
      alive: true,
      draining: false,
    };

    child.stderr.on("data", (d: Buffer) => {
      entry.stderrBuf = (entry.stderrBuf + d.toString("utf-8")).slice(-2000);
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const clientApp = acp
      .client({ name: "nous-node-agent" })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        const p = ctx.params;
        const turn = entry.activeTurnsBySession.get(p.sessionId);
        const decision: ApprovalDecision = turn?.onApprovalRequest
          ? await turn.onApprovalRequest({
              toolCallId: p.toolCall.toolCallId,
              title: p.toolCall.title ?? "Tool call",
              kind: p.toolCall.kind ?? undefined,
              rawInput: p.toolCall.rawInput,
              options: p.options.map((o) => ({
                optionId: o.optionId,
                name: o.name,
                kind: o.kind,
              })),
            })
          : "reject";

        const optionId = mapDecisionToAcpOption(
          decision,
          p.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        );
        return { outcome: { outcome: "selected", optionId } };
      })
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        const { sessionId, update: u } = ctx.params;
        if (u.sessionUpdate === "config_option_update") {
          this.recordSessionConfigOptions(entry, sessionId, u.configOptions);
          return;
        }
        const turn = entry.activeTurnsBySession.get(sessionId);
        if (!turn) return;

        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            if (u.content.type === "text") {
              turn.textChunks.push(u.content.text);
              turn.onEvent({ type: "text_delta", text: u.content.text });
            }
            break;
          case "agent_thought_chunk":
            if (u.content.type === "text") {
              turn.onEvent({ type: "thinking_delta", text: u.content.text });
            }
            break;
          case "tool_call":
            turn.toolStartTimes.set(u.toolCallId, Date.now());
            turn.onEvent({
              type: "tool_start",
              callId: u.toolCallId,
              name: u.title ?? "tool",
              input: u.rawInput ?? {},
            });
            break;
          case "tool_call_update":
            if (u.status === "completed" || u.status === "failed") {
              const started = turn.toolStartTimes.get(u.toolCallId) ?? Date.now();
              turn.onEvent({
                type: "tool_end",
                callId: u.toolCallId,
                output:
                  typeof u.rawOutput === "string"
                    ? u.rawOutput
                    : JSON.stringify(u.rawOutput ?? {}),
                isError: u.status === "failed",
                durationMs: Math.max(0, Date.now() - started),
              });
            }
            break;
          case "usage_update": {
            const parsed = parseUsageObject(u._meta ?? u);
            if (parsed) {
              turn.lastUsageUpdate = parsed;
            }
            break;
          }
          default:
            break;
        }
      });

    const conn = clientApp.connect(stream);
    entry.conn = conn;

    child.once("exit", () => {
      entry.alive = false;
      if (this.pool.get(poolKey) === entry) {
        this.pool.delete(poolKey);
      }
      this.drainingEntries.delete(entry);
    });
    void conn.closed.finally(() => {
      entry.alive = false;
    });

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    let onInitAbort: (() => void) | undefined;
    try {
      const init = await Promise.race([
        conn.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          // Honest capability advertisement: agent CLI executes file/shell tools inside its own sandbox.
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "nous-node-agent", version: "0.5.3" },
        }),
        new Promise<never>((_, reject) => {
          initTimer = setTimeout(
            () =>
              reject(
                new Error(
                  `ACP initialize timeout (${this.initTimeoutMs}ms) for ${this.config.id}: ${entry.stderrBuf}`,
                ),
              ),
            this.initTimeoutMs,
          );
          onInitAbort = () => {
            reject(new Error(`ACP turn aborted during initialize for ${this.config.id}`));
          };
          if (spawnAbortSignal.aborted) {
            onInitAbort();
          } else {
            spawnAbortSignal.addEventListener("abort", onInitAbort, { once: true });
          }
        }),
      ]).finally(() => {
        if (initTimer) clearTimeout(initTimer);
        if (onInitAbort) spawnAbortSignal.removeEventListener("abort", onInitAbort);
      });

      const caps = init.agentCapabilities as Record<string, unknown> | undefined;
      const sessCaps = caps?.sessionCapabilities as Record<string, unknown> | undefined;
      entry.capabilities = extractHonestCapabilities(init);
      entry.supportsNativeSystemPrompt = Boolean(sessCaps?.systemPrompt);
      entry.supportsSessionResumeMethod = Boolean(sessCaps?.resume);
      entry.supportsSessionLoadMethod = Boolean(caps?.loadSession);

      this.pool.set(poolKey, entry);
      return entry;
    } catch (err) {
      await this.evictProcess(poolKey, entry);
      throw err;
    }
  }

  private recordSessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    configOptions: acp.SessionConfigOption[] | null | undefined,
  ): void {
    if (!configOptions || configOptions.length === 0) return;
    entry.sessionConfigOptions.set(sessionId, configOptions);

    const hasEffortOption = configOptions.some((o) => {
      const id = String(o.id ?? "");
      const name = String(o.name ?? "");
      return (
        o.category === "thought_level" ||
        /(effort|reasoning|thought)/i.test(id) ||
        /(effort|reasoning|thought)/i.test(name)
      );
    });
    if (hasEffortOption && !entry.capabilities.supportsEffort) {
      entry.capabilities = { ...entry.capabilities, supportsEffort: true };
    }
  }

  private resolveSelectOptionValue(
    option: acp.SessionConfigOption | undefined,
    desired: string,
  ): string {
    if (!option || option.type !== "select" || !Array.isArray(option.options)) {
      return desired;
    }
    const flatValues: Array<{ value: string; name?: string }> = [];
    for (const item of option.options as Array<Record<string, unknown>>) {
      if (typeof item.value === "string") {
        flatValues.push({ value: item.value, name: typeof item.name === "string" ? item.name : undefined });
      } else if (Array.isArray(item.options)) {
        for (const nested of item.options as Array<Record<string, unknown>>) {
          if (typeof nested.value === "string") {
            flatValues.push({
              value: nested.value,
              name: typeof nested.name === "string" ? nested.name : undefined,
            });
          }
        }
      }
    }
    if (flatValues.length === 0) return desired;
    const exact = flatValues.find((v) => v.value === desired);
    if (exact) return exact.value;
    const lower = desired.toLowerCase();
    const ci = flatValues.find(
      (v) => v.value.toLowerCase() === lower || v.name?.toLowerCase() === lower,
    );
    if (ci) return ci.value;
    // Map xhigh -> max/extra_high when agent uses alternate naming
    if (lower === "xhigh") {
      const xhighAlias = flatValues.find((v) =>
        /^(max|extra[_-]?high|highest|very[_-]?high)$/i.test(v.value),
      );
      if (xhighAlias) return xhighAlias.value;
    }
    return desired;
  }

  private async resolveOrCreateSession(
    entry: WarmProcessEntry,
    opts: AcpRunTurnOptions,
    mcpServers: acp.McpServer[],
  ): Promise<{ sessionId: string; resumed: boolean }> {
    const nativeSystemPrompt =
      entry.supportsNativeSystemPrompt && opts.systemPrompt?.trim()
        ? {
            mode: "append" as const,
            content: [{ type: "text" as const, text: opts.systemPrompt.trim() }],
          }
        : undefined;

    // 1. Already live in this warm ACP process -> direct reuse with zero overhead
    if (opts.nativeSessionRef && entry.knownSessions.has(opts.nativeSessionRef)) {
      return { sessionId: opts.nativeSessionRef, resumed: true };
    }

    // 2. Try native resume / loadSession when agent advertises support
    if (opts.nativeSessionRef && entry.capabilities.supportsNativeResume) {
      if (entry.supportsSessionResumeMethod) {
        try {
          const req: Record<string, unknown> = {
            sessionId: opts.nativeSessionRef,
            cwd: opts.cwd,
            mcpServers,
            ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
          };
          const resp = (await entry.conn.agent.request(
            acp.methods.agent.session.resume,
            req as acp.ResumeSessionRequest,
          )) as acp.ResumeSessionResponse | undefined;
          entry.knownSessions.add(opts.nativeSessionRef);
          this.recordSessionConfigOptions(entry, opts.nativeSessionRef, resp?.configOptions);
          if (nativeSystemPrompt) {
            entry.systemPromptAppliedSessions.add(opts.nativeSessionRef);
          }
          return { sessionId: opts.nativeSessionRef, resumed: true };
        } catch {
          // Fall through to session/load or session/new
        }
      }

      if (entry.supportsSessionLoadMethod) {
        try {
          const req: Record<string, unknown> = {
            sessionId: opts.nativeSessionRef,
            cwd: opts.cwd,
            mcpServers,
            ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
          };
          const resp = (await entry.conn.agent.request(
            acp.methods.agent.session.load,
            req as acp.LoadSessionRequest,
          )) as acp.LoadSessionResponse | undefined;
          entry.knownSessions.add(opts.nativeSessionRef);
          this.recordSessionConfigOptions(entry, opts.nativeSessionRef, resp?.configOptions);
          if (nativeSystemPrompt) {
            entry.systemPromptAppliedSessions.add(opts.nativeSessionRef);
          }
          return { sessionId: opts.nativeSessionRef, resumed: true };
        } catch {
          // Fall through to creating a fresh session
        }
      }
    }

    // 3. Create fresh ACP session
    const newReq: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers,
      ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
    };
    const created = await entry.conn.agent.request(
      acp.methods.agent.session.new,
      newReq as acp.NewSessionRequest,
    );
    entry.knownSessions.add(created.sessionId);
    this.recordSessionConfigOptions(entry, created.sessionId, created.configOptions);
    if (nativeSystemPrompt) {
      entry.systemPromptAppliedSessions.add(created.sessionId);
    }
    return { sessionId: created.sessionId, resumed: false };
  }

  private async applySessionConfigOptions(
    entry: WarmProcessEntry,
    sessionId: string,
    model: string | undefined,
    effort: EffortLevel | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if ((!model && !effort) || signal?.aborted) return;
    const options = entry.sessionConfigOptions.get(sessionId) ?? [];
    const applied = entry.appliedOptions.get(sessionId) ?? {};
    const allowFallbackIds = entry.capabilities.supportsEffort || options.length > 0;

    if (model && applied.model !== model && !signal?.aborted) {
      const modelOpt = options.find(
        (o) =>
          o.category === "model" ||
          o.id === "model" ||
          /(^|[_-])model$/i.test(String(o.id ?? "")),
      );
      const configId = modelOpt?.id ?? (allowFallbackIds ? "model" : null);
      if (configId) {
        const mappedModel = this.resolveSelectOptionValue(modelOpt, model);
        try {
          const resp = await entry.conn.agent.request(
            acp.methods.agent.session.setConfigOption,
            { sessionId, configId, value: mappedModel },
          );
          this.recordSessionConfigOptions(entry, sessionId, resp?.configOptions);
          applied.model = model;
        } catch {
          // Agent does not support changing this config option; proceed gracefully
        }
      }
    }

    if (effort && applied.effort !== effort && !signal?.aborted) {
      const latestOptions = entry.sessionConfigOptions.get(sessionId) ?? options;
      const effortOpt = latestOptions.find((o) => {
        const id = String(o.id ?? "");
        const name = String(o.name ?? "");
        return (
          o.category === "thought_level" ||
          /(effort|reasoning|thought)/i.test(id) ||
          /(effort|reasoning|thought)/i.test(name)
        );
      });
      const configId = effortOpt?.id ?? (allowFallbackIds ? "effort" : null);
      if (configId) {
        const mappedEffort = this.resolveSelectOptionValue(effortOpt, effort);
        try {
          const resp = await entry.conn.agent.request(
            acp.methods.agent.session.setConfigOption,
            { sessionId, configId, value: mappedEffort },
          );
          this.recordSessionConfigOptions(entry, sessionId, resp?.configOptions);
          applied.effort = effort;
        } catch {
          // Agent does not support effort config option; proceed gracefully
        }
      }
    }

    entry.appliedOptions.set(sessionId, applied);
  }

  private async evictProcess(poolKey: string, entry: WarmProcessEntry): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.alive = false;
    this.drainingEntries.delete(entry);
    if (this.pool.get(poolKey) === entry) {
      this.pool.delete(poolKey);
    }
    try {
      entry.conn?.close();
    } catch {
      // ignore
    }
    entry.child.stdin.destroy();
    entry.child.stdout.destroy();
    entry.child.stderr.destroy();
    if (entry.child.pid) {
      await killProcessTree(entry.child.pid, 500).catch(() => undefined);
    }
    await Promise.race([entry.childClosed, new Promise<void>((r) => setTimeout(r, 2000))]);
    entry.cleanupSandbox();
  }
}
