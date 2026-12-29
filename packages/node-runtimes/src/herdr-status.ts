import { createHash } from "node:crypto";
import {
  isAttentionTerminalState,
  type PtyStatusSnapshotParams,
  type TerminalAgentState,
  type TerminalStatusEntry,
} from "@nous/protocol";
import type { HerdrTerminalInfo } from "./herdr-pty.js";

export const DEFAULT_HERDR_ACTIVE_POLL_MS = 4_000;
export const DEFAULT_HERDR_IDLE_POLL_MS = 15_000;
export const DEFAULT_HERDR_HEARTBEAT_SYNC_MS = 60_000;
export const DEFAULT_HERDR_SNIPPET_LINES = 20;
export const DEFAULT_HERDR_MAX_SNIPPET_CHARS = 1024;

export interface HerdrStatusRuntimeLike {
  list(): Promise<HerdrTerminalInfo[]>;
  read(target: string, lines?: number): Promise<string>;
}

export interface HerdrStatusWatcherOptions {
  nodeId: string;
  /** Runtime instance or lazy resolver (e.g. `() => this.pty`). `null` runs as a silent no-op. */
  runtime: HerdrStatusRuntimeLike | (() => HerdrStatusRuntimeLike | null) | null;
  /** Callback invoked when a status snapshot or delta should be sent to Hub. */
  onSnapshot: (snapshot: PtyStatusSnapshotParams) => void;
  /** Fast poll interval when at least one herdr terminal is active/tracked. Default 4_000 ms. */
  activePollMs?: number;
  /** Slow idle backoff poll interval when no herdr terminals exist. Default 15_000 ms. */
  idlePollMs?: number;
  /** Periodic full heartbeat sync interval even without changes. Default 60_000 ms (0 disables). */
  heartbeatSyncMs?: number;
  /** Number of tail lines read when a terminal enters or changes turn in an attention state. Default 20. */
  snippetLines?: number;
  /** Max length in characters for redacted tail snippets. Default 1024. */
  maxSnippetChars?: number;
  /** Injectable clock for deterministic unit tests. Default `() => Date.now()`. */
  now?: () => number;
  /** Call `.unref()` on poll timers so watcher never blocks process exit. Default `true`. */
  unrefTimers?: boolean;
}

export interface HerdrStatusPollResult {
  polled: boolean;
  emitted: boolean;
  delta?: boolean;
  terminalCount: number;
  nextIntervalMs: number;
}

const STATE_EXACT_MAP: Record<string, TerminalAgentState> = {
  // Needs approval / confirmation
  needs_approval: "needs_approval",
  awaiting_approval: "needs_approval",
  waiting_approval: "needs_approval",
  approval: "needs_approval",
  approval_required: "needs_approval",
  permission: "needs_approval",
  needs_permission: "needs_approval",
  waiting_permission: "needs_approval",
  confirm: "needs_approval",
  confirmation: "needs_approval",

  // Waiting for human input / OSC 7501 blocked
  waiting_input: "waiting_input",
  waiting_for_input: "waiting_input",
  awaiting_input: "waiting_input",
  needs_input: "waiting_input",
  waiting: "waiting_input",
  blocked: "waiting_input",
  input: "waiting_input",
  prompt: "waiting_input",
  needs_attention: "waiting_input",
  attention: "waiting_input",
  paused: "waiting_input",
  question: "waiting_input",
  ask: "waiting_input",

  // Errored / failed
  errored: "errored",
  error: "errored",
  failed: "errored",
  failure: "errored",
  crashed: "errored",
  fatal: "errored",
  panic: "errored",

  // Running / active
  running: "running",
  working: "running",
  busy: "running",
  active: "running",
  streaming: "running",
  thinking: "running",
  executing: "running",
  starting: "running",
  in_progress: "running",

  // Idle / ready
  idle: "idle",
  ready: "idle",
  done: "idle",
  completed: "idle",
  finished: "idle",
  standby: "idle",
  sleeping: "idle",
  sleep: "idle",

  // Exited / stopped
  exited: "exited",
  exit: "exited",
  stopped: "exited",
  closed: "exited",
  terminated: "exited",
  dead: "exited",
  killed: "exited",
};

function mapSingleStateToken(raw: string | null | undefined): TerminalAgentState | null {
  if (!raw) return null;
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
  if (!norm) return null;
  const exact = STATE_EXACT_MAP[norm];
  if (exact) return exact;

  if (norm.includes("approv") || norm.includes("permiss")) return "needs_approval";
  if (norm.includes("wait") || norm.includes("block") || norm.includes("prompt") || norm.includes("input")) {
    return "waiting_input";
  }
  if (norm.includes("err") || norm.includes("fail") || norm.includes("crash")) return "errored";
  if (norm.includes("exit") || norm.includes("stop") || norm.includes("dead") || norm.includes("kill")) {
    return "exited";
  }
  if (norm.includes("run") || norm.includes("work") || norm.includes("busy") || norm.includes("think")) {
    return "running";
  }
  if (norm.includes("idle") || norm.includes("ready") || norm.includes("done")) return "idle";
  return null;
}

/**
 * Normalizes raw `herdr-core` (`hc ls --json` / OSC 7501) `state` and `status` values
 * into the canonical `TerminalAgentState` union.
 */
export function normalizeHerdrTerminalState(
  rawState?: string | null,
  rawStatus?: string | null,
): TerminalAgentState {
  return mapSingleStateToken(rawState) ?? mapSingleStateToken(rawStatus) ?? "unknown";
}

// ANSI CSI / OSC / single-char escape stripper
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OTHER_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strips ANSI escape sequences and non-printable control characters while preserving newlines and tabs.
 */
export function stripAnsiAndControlChars(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_OTHER_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

interface RedactionRule {
  regex: RegExp;
  replacement: string;
}

/**
 * Defense-in-depth secret redaction rules aligned with `@nous/knowledge`'s `secret-guard.ts`
 * so credentials, API keys, JWTs, cookies, or private keys echoed in a terminal are NEVER
 * transmitted to Hub or persisted in SQLite.
 */
const TERMINAL_SECRET_REDACTION_RULES: RedactionRule[] = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bnous_(?:enroll_)?[a-f0-9]{16,}\b/gi,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /(?<![A-Za-z0-9_])(bot)?\d{7,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@"'`<>{}]*:)(?!\[REDACTED(?:_[A-Z0-9]+)?\]@)([^/@?#\s"'`<>{}]+)(@[^\s/"'`<>{}]+)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /([?&#](?:token|access_token|id_token|refresh_token|api_key|apikey|code|secret|password|passwd|session_id|sid|auth|sig|signature)=)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^&#\s"'`<>()[\]{};,]*\.\.\.)([^&#\s"'`<>()[\]{};,]+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /\b(Bearer[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])[A-Za-z0-9._~+/-]{12,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])(["']?(?:Proxy-)?Authorization["']?[ \t]*:[ \t]*["']?(?:Basic|Token)[ \t]+)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([A-Za-z0-9._~+/-]{4,}=*)(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])(["']?X-(?:API-Key|Auth-Token)["']?[ \t]*:[ \t]*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])(?![^\s"'`]*\.\.\.)([^\s"'`,;}\]\r\n]{4,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex:
      /(?<![A-Za-z0-9_-])((?:Set-)?Cookie[ \t]*:[ \t]*)(?=\S)(?!\[REDACTED(?:_[A-Z0-9]+)?\](?:[ \t]*(?:[\r\n"']|$)))(?!<[^>\r\n"']+>(?:[\r\n"']|$))(?!\$\{)(?!\$[A-Z_])([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex:
      /(?<!\b(?:const|let|var)\s+)\b((?:[A-Z0-9_]*_)?(?:app_secret|bot_token|api[_-]?key|auth_token|access_token|refresh_token|private_key|client_secret|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()([A-Za-z0-9_\-.+/@!$%^&*:=]{8,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

/**
 * Strips ANSI escape sequences, redacts potential secrets, trims blank edges,
 * and clamps to the trailing `maxChars` characters (default <= 1024).
 */
export function redactTerminalSnippet(
  raw: string,
  maxChars = DEFAULT_HERDR_MAX_SNIPPET_CHARS,
): string {
  if (!raw) return "";
  let out = stripAnsiAndControlChars(raw);
  for (const rule of TERMINAL_SECRET_REDACTION_RULES) {
    out = out.replace(rule.regex, rule.replacement);
  }
  const trimmedLines = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""));

  while (trimmedLines.length > 0 && trimmedLines[0] === "") {
    trimmedLines.shift();
  }
  while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1] === "") {
    trimmedLines.pop();
  }

  const joined = trimmedLines.join("\n").trim();
  const safeLimit = Math.max(1, Math.min(1024, Math.trunc(maxChars)));
  if (joined.length <= safeLimit) {
    return joined;
  }
  if (safeLimit <= 1) {
    return joined.slice(-safeLimit);
  }
  return `…${joined.slice(-(safeLimit - 1))}`;
}

const SPINNER_GLYPHS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷]/g;
const CLOCK_TIMESTAMP_RE = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b/g;
const ELAPSED_COUNTER_RE = /\(\s*\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|m|min|mins)\s*\)/gi;

/**
 * Normalizes the tail prompt text for deterministic fingerprinting so volatile clock ticks
 * or spinner glyphs do not cause spurious re-alerts, while genuinely new prompts produce
 * a distinct fingerprint.
 */
export function normalizePromptTailForFingerprint(snippet?: string | null): string {
  if (!snippet) return "";
  const lines = stripAnsiAndControlChars(snippet)
    .split("\n")
    .map((line) =>
      line
        .replace(SPINNER_GLYPHS_RE, "")
        .replace(CLOCK_TIMESTAMP_RE, "")
        .replace(ELAPSED_COUNTER_RE, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  return lines.slice(-8).join("\n").slice(-512);
}

/**
 * Computes a deterministic SHA-256 fingerprint from `state + turn + normalized tail prompt`.
 */
export function computeTerminalAttentionFingerprint(input: {
  state: TerminalAgentState;
  turn?: number | null;
  snippet?: string | null;
}): string {
  const turn =
    typeof input.turn === "number" && Number.isFinite(input.turn)
      ? Math.trunc(input.turn)
      : null;
  const prompt = normalizePromptTailForFingerprint(input.snippet);
  const canonical = JSON.stringify({
    state: input.state,
    turn,
    prompt,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

function isBinaryMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /\bENOENT\b/i.test(message);
}

function isNoServerRunningError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /no server running|server is not running|ECONNREFUSED|not running/i.test(message);
}

function hasEntryChanged(prev: TerminalStatusEntry | undefined, next: TerminalStatusEntry): boolean {
  if (!prev) return true;
  return (
    prev.state !== next.state ||
    prev.turn !== next.turn ||
    prev.fingerprint !== next.fingerprint ||
    prev.agent !== next.agent ||
    prev.name !== next.name ||
    prev.cwd !== next.cwd ||
    prev.snippet !== next.snippet
  );
}

/**
 * Adaptive, low-overhead watcher for `herdr-core` (`hc`) terminal agent states.
 *
 * - Fast polls at `activePollMs` (4s) while any herdr terminal exists, backing off to
 *   `idlePollMs` (15s) when zero terminals exist or when `hc` is not installed (silent no-op).
 * - Calls `runtime.read()` ONLY when a terminal transitions into an attention state
 *   (`waiting_input` / `needs_approval` / `errored`) or advances to a new turn while in one.
 * - Emits incremental delta snapshots (`delta: true`) when tracked terminals change, and
 *   authoritative full snapshots (`delta: false`) on first sync, terminal disappearance,
 *   reconnect/forceFull sync, or periodic heartbeat sync.
 */
export class HerdrStatusWatcher {
  private readonly nodeId: string;
  private readonly runtimeProvider: () => HerdrStatusRuntimeLike | null;
  private readonly onSnapshot: (snapshot: PtyStatusSnapshotParams) => void;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private readonly heartbeatSyncMs: number;
  private readonly snippetLines: number;
  private readonly maxSnippetChars: number;
  private readonly now: () => number;
  private readonly unrefTimers: boolean;

  private readonly tracked = new Map<string, TerminalStatusEntry>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pollInFlight: Promise<HerdrStatusPollResult> | null = null;
  private currentPollIntervalMs: number;
  private hasEmittedOnce = false;
  private lastEmitAt = 0;

  constructor(opts: HerdrStatusWatcherOptions) {
    this.nodeId = opts.nodeId;
    const rawRuntime = opts.runtime;
    this.runtimeProvider =
      typeof rawRuntime === "function" ? rawRuntime : () => rawRuntime;
    this.onSnapshot = opts.onSnapshot;
    this.activePollMs = Math.max(50, opts.activePollMs ?? DEFAULT_HERDR_ACTIVE_POLL_MS);
    this.idlePollMs = Math.max(this.activePollMs, opts.idlePollMs ?? DEFAULT_HERDR_IDLE_POLL_MS);
    this.heartbeatSyncMs = Math.max(0, opts.heartbeatSyncMs ?? DEFAULT_HERDR_HEARTBEAT_SYNC_MS);
    this.snippetLines = Math.max(1, Math.min(200, opts.snippetLines ?? DEFAULT_HERDR_SNIPPET_LINES));
    this.maxSnippetChars = Math.max(
      64,
      Math.min(1024, opts.maxSnippetChars ?? DEFAULT_HERDR_MAX_SNIPPET_CHARS),
    );
    this.now = opts.now ?? (() => Date.now());
    this.unrefTimers = opts.unrefTimers ?? true;
    this.currentPollIntervalMs = this.idlePollMs;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getCurrentPollIntervalMs(): number {
    return this.currentPollIntervalMs;
  }

  public getTrackedTerminals(): TerminalStatusEntry[] {
    return [...this.tracked.values()];
  }

  public start(opts?: { forceFull?: boolean }): void {
    if (this.running) {
      if (opts?.forceFull) {
        void this.pollOnce({ forceFull: true });
      }
      return;
    }
    this.running = true;
    void this.pollAndSchedule(opts?.forceFull ? { forceFull: true } : undefined);
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  public async pollOnce(opts?: { forceFull?: boolean }): Promise<HerdrStatusPollResult> {
    while (this.pollInFlight) {
      const prev = await this.pollInFlight;
      if (!opts?.forceFull) {
        return prev;
      }
    }
    const run = this.executePoll(opts);
    this.pollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pollInFlight === run) {
        this.pollInFlight = null;
      }
    }
  }

  private async pollAndSchedule(opts?: { forceFull?: boolean }): Promise<void> {
    if (!this.running) return;
    const res = await this.pollOnce(opts);
    if (!this.running) return;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollAndSchedule();
    }, res.nextIntervalMs);
    if (this.unrefTimers) {
      this.timer.unref?.();
    }
  }

  private async executePoll(opts?: { forceFull?: boolean }): Promise<HerdrStatusPollResult> {
    const runtime = this.runtimeProvider();
    if (!runtime) {
      this.currentPollIntervalMs = this.idlePollMs;
      return {
        polled: false,
        emitted: false,
        terminalCount: 0,
        nextIntervalMs: this.idlePollMs,
      };
    }

    let rawList: HerdrTerminalInfo[];
    try {
      rawList = await runtime.list();
    } catch (err) {
      if (isBinaryMissingError(err)) {
        this.currentPollIntervalMs = this.idlePollMs;
        return {
          polled: false,
          emitted: false,
          terminalCount: 0,
          nextIntervalMs: this.idlePollMs,
        };
      }
      if (isNoServerRunningError(err)) {
        const hadTracked = this.tracked.size > 0;
        this.tracked.clear();
        this.currentPollIntervalMs = this.idlePollMs;
        if (hadTracked) {
          const ts = this.now();
          this.hasEmittedOnce = true;
          this.lastEmitAt = ts;
          this.onSnapshot({
            nodeId: this.nodeId,
            timestamp: ts,
            terminals: [],
            delta: false,
          });
          return {
            polled: true,
            emitted: true,
            delta: false,
            terminalCount: 0,
            nextIntervalMs: this.idlePollMs,
          };
        }
        return {
          polled: true,
          emitted: false,
          terminalCount: 0,
          nextIntervalMs: this.idlePollMs,
        };
      }
      // Transient list failure: keep existing state without throwing or spamming
      this.currentPollIntervalMs = this.tracked.size > 0 ? this.activePollMs : this.idlePollMs;
      return {
        polled: false,
        emitted: false,
        terminalCount: this.tracked.size,
        nextIntervalMs: this.currentPollIntervalMs,
      };
    }

    const nowTs = this.now();
    const nextTracked = new Map<string, TerminalStatusEntry>();

    for (const raw of rawList) {
      const address = raw.address?.trim() || raw.name?.trim();
      if (!address) continue;

      const prev = this.tracked.get(address);
      const state = normalizeHerdrTerminalState(raw.state, raw.status);
      const turn =
        typeof raw.turn === "number" && Number.isFinite(raw.turn) && raw.turn >= 0
          ? Math.trunc(raw.turn)
          : undefined;
      const name = raw.name?.trim() || undefined;
      const agent = raw.agent?.trim() || undefined;
      const cwd = raw.cwd?.trim() || undefined;
      const rawState = raw.state?.trim() || undefined;
      const status = raw.status?.trim() || undefined;

      let snippet: string | undefined;
      let fingerprint: string | undefined;

      if (isAttentionTerminalState(state)) {
        const shouldReadSnippet =
          !prev || prev.state !== state || prev.turn !== turn || !prev.fingerprint;
        if (shouldReadSnippet) {
          const rawTail = await runtime.read(address, this.snippetLines).catch(() => "");
          const redacted = redactTerminalSnippet(rawTail, this.maxSnippetChars);
          snippet = redacted.length > 0 ? redacted : undefined;
          fingerprint = computeTerminalAttentionFingerprint({
            state,
            turn: turn ?? null,
            snippet: snippet ?? null,
          });
        } else {
          snippet = prev.snippet;
          fingerprint = prev.fingerprint;
        }
      }

      nextTracked.set(address, {
        address,
        ...(name ? { name } : {}),
        ...(agent ? { agent } : {}),
        state,
        ...(rawState ? { rawState } : {}),
        ...(status ? { status } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(cwd ? { cwd } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
        ...(fingerprint !== undefined ? { fingerprint } : {}),
      });
    }

    let removedCount = 0;
    for (const prevAddr of this.tracked.keys()) {
      if (!nextTracked.has(prevAddr)) {
        removedCount += 1;
      }
    }

    const changedEntries: TerminalStatusEntry[] = [];
    for (const [addr, entry] of nextTracked.entries()) {
      if (hasEntryChanged(this.tracked.get(addr), entry)) {
        changedEntries.push(entry);
      }
    }

    const hadTrackedBefore = this.tracked.size > 0;
    this.tracked.clear();
    for (const [addr, entry] of nextTracked.entries()) {
      this.tracked.set(addr, entry);
    }

    this.currentPollIntervalMs = nextTracked.size > 0 ? this.activePollMs : this.idlePollMs;

    const hasChanges = removedCount > 0 || changedEntries.length > 0;
    const heartbeatDue =
      this.heartbeatSyncMs > 0 &&
      this.hasEmittedOnce &&
      nextTracked.size > 0 &&
      nowTs - this.lastEmitAt >= this.heartbeatSyncMs;

    let shouldEmit = false;
    let isDelta = false;
    let payloadTerminals: TerminalStatusEntry[] = [];

    if (opts?.forceFull) {
      if (nextTracked.size > 0 || hadTrackedBefore || this.hasEmittedOnce) {
        shouldEmit = true;
        isDelta = false;
        payloadTerminals = [...nextTracked.values()];
      }
    } else if (hasChanges) {
      shouldEmit = true;
      if (!this.hasEmittedOnce || removedCount > 0 || nextTracked.size === 0) {
        isDelta = false;
        payloadTerminals = [...nextTracked.values()];
      } else {
        isDelta = true;
        payloadTerminals = changedEntries;
      }
    } else if (heartbeatDue) {
      shouldEmit = true;
      isDelta = false;
      payloadTerminals = [...nextTracked.values()];
    }

    if (shouldEmit) {
      this.hasEmittedOnce = true;
      this.lastEmitAt = nowTs;
      this.onSnapshot({
        nodeId: this.nodeId,
        timestamp: nowTs,
        terminals: payloadTerminals,
        delta: isDelta,
      });
    }

    return {
      polled: true,
      emitted: shouldEmit,
      ...(shouldEmit ? { delta: isDelta } : {}),
      terminalCount: nextTracked.size,
      nextIntervalMs: this.currentPollIntervalMs,
    };
  }
}
