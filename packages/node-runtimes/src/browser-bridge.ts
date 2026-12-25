import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import {
  BrowserNetworkRequestSummarySchema,
  type BrowserActionParams,
  type BrowserInputEvent,
  type BrowserLeaseRequest,
  type BrowserListProfilesResult,
  type BrowserListTabsResult,
  type BrowserNetworkRequestSummary,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserSsoProbeParams,
  type BrowserStreamFrame,
  type BrowserTabInfo,
  type BrowserTabLease,
  type BrowserTabOwner,
} from "@nous/protocol";
import { resolveAgentBrowserBinary } from "./doctor.js";
import {
  killProcessTree,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const DEFAULT_CLI_TIMEOUT_MS = 45_000;
const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDLE_LEASE_TTL_MS = 35 * 60 * 1000;
const DEFAULT_IDLE_REAPER_INTERVAL_MS = 60 * 1000;

const NAVIGATION_CAPABLE_ACTIONS = new Set<BrowserActionParams["action"]>([
  "open",
  "click",
  "dblclick",
  "press",
  "back",
  "forward",
  "reload",
  "wait",
  "dialog",
  "frame",
]);

export type BrowserGuardErrorCode = "BROWSER_DOMAIN_BLOCKED" | "BROWSER_SCHEME_BLOCKED";

export class BrowserGuardError extends Error {
  constructor(
    public readonly code: BrowserGuardErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "BrowserGuardError";
  }
}

export interface BrowserCliRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BrowserCliExecutor {
  run(
    args: string[],
    env?: NodeJS.ProcessEnv,
    opts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }>;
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

export interface BrowserScreenshotPayload {
  mimeType: "image/jpeg";
  base64: string;
  byteSize: number;
  annotations?: unknown[];
}

export interface BrowserActionResult {
  leaseId: string;
  action: BrowserActionParams["action"];
  output: string;
  screenshot?: BrowserScreenshotPayload;
  networkRequests?: BrowserNetworkRequestSummary[];
}

interface InternalLease extends BrowserTabLease {
  label: string;
  allowedDomains: string[];
  ephemeral: boolean;
  sessionName: string;
  owner: BrowserTabOwner;
  lastUsedAt: number;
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

interface RawAgentBrowserTab {
  tabId?: string;
  targetId?: string;
  label?: string | null;
  title?: string;
  url?: string;
  active?: boolean;
}

interface RawNetworkRequest {
  requestId?: string;
  id?: string;
  method?: string;
  url?: string;
  status?: number | null;
  resourceType?: string;
  durationMs?: number | null;
  failed?: boolean;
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

function makeAbortError(reason?: unknown): Error {
  const err = new Error(
    reason instanceof Error
      ? `Browser action aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Browser action aborted: ${reason}`
        : "Browser action aborted",
  );
  err.name = "AbortError";
  return err;
}

function sanitizeInsertTextError(err: unknown, sensitiveText: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted =
    sensitiveText && sensitiveText.length >= 2
      ? raw.split(sensitiveText).join("[REDACTED]")
      : raw;
  const wrapped = new Error(redactBrowserText(redacted));
  if (err instanceof Error && err.name) {
    wrapped.name = err.name;
  }
  return wrapped;
}

function unwrapAgentBrowserJson<T>(raw: string): T {
  const parsed = JSON.parse(raw) as { data?: T } & T;
  return (parsed && typeof parsed === "object" && "data" in parsed && parsed.data !== undefined
    ? parsed.data
    : parsed) as T;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?id|session[_-]?token|sid|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|code|auth|authorization|jwt|bearer|sig|signature|cookie|csrf|xsrf|private[_-]?key|x-amz-security-token|x-amz-signature|x-amz-credential)$/i;

/**
 * Redacts embedded credentials and sensitive query/hash parameters from URLs
 * while keeping origin, path, and harmless query parameters readable.
 */
export function redactBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return trimmed;

  try {
    const parsed = new URL(trimmed);
    let mutated = false;

    if (parsed.username || parsed.password) {
      parsed.username = "REDACTED";
      parsed.password = "";
      mutated = true;
    }

    const keys = [...new Set([...parsed.searchParams.keys()])];
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        const count = parsed.searchParams.getAll(key).length;
        parsed.searchParams.delete(key);
        for (let i = 0; i < count; i++) {
          parsed.searchParams.append(key, "[REDACTED]");
        }
        mutated = true;
      }
    }

    if (parsed.hash && parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      const redactedHash = hashBody.replace(
        /((?:^|[&#])(?:access_token|refresh_token|id_token|auth_token|token|code|api_key|apikey|secret|password|jwt|session_id)=)([^&#]+)/gi,
        "$1[REDACTED]",
      );
      if (redactedHash !== hashBody) {
        parsed.hash = `#${redactedHash}`;
        mutated = true;
      }
    }

    if (!mutated) return trimmed;
    return parsed
      .toString()
      .replaceAll("%5BREDACTED%5D", "[REDACTED]")
      .replace("REDACTED@", "[REDACTED]@");
  } catch {
    return trimmed
      .replace(
        /([?&](?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|secret|password|passwd|code|auth|jwt|session_id|sid|sig|signature|cookie)=)([^&#\s"'<>]+)/gi,
        "$1[REDACTED]",
      )
      .replace(
        /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'<>]+:[^/@?#\s"'<>]+)(@)/gi,
        "$1[REDACTED]$3",
      );
  }
}

const BROWSER_TEXT_REDACTION_RULES: ReadonlyArray<{
  regex: RegExp;
  replacement: string;
}> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_SECRET]",
  },
  // JSON-encoded sensitive HTTP headers
  {
    regex: /("(?:set-cookie|cookie)"\s*:\s*")([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex: /("authorization"\s*:\s*"(?:(?:Bearer|Basic|Token|Digest)\s+)?)([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex: /("(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|api-key)"\s*:\s*")([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  // Plaintext / raw HTTP headers
  {
    regex: /(\b(?:set-cookie|cookie)\s*:\s*)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(\bauthorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest)\s+)?)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(\b(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|api-key)\s*:\s*)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // JWTs (header.payload.signature)
  {
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Standalone Bearer / Basic credentials
  {
    regex: /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\b)[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // Well-known secret prefixes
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
];

/**
 * Self-contained browser output sanitizer that strips Cookie/Set-Cookie/Authorization/X-API-Key
 * headers, JWTs, well-known API tokens, and sensitive URL query parameters before returning
 * text to agents, logs, or SQLite.
 */
export function redactBrowserText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { regex, replacement } of BROWSER_TEXT_REDACTION_RULES) {
    out = out.replace(regex, replacement);
  }
  out = out.replace(/https?:\/\/[^\s"'<>\\]+/gi, (matchedUrl) => redactBrowserUrl(matchedUrl));
  return out;
}

/**
 * Enforces strict http/https scheme allowlist (plus optional `about:blank` for initial empty tab).
 */
function assertSafeBrowserUrl(
  label: string,
  rawUrl: string,
  opts: { allowAboutBlank?: boolean } = {},
): string {
  const safe = assertNonFlagArg(label, rawUrl.trim());
  if (opts.allowAboutBlank && safe === "about:blank") {
    return "about:blank";
  }
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    throw new BrowserGuardError("BROWSER_SCHEME_BLOCKED", `Invalid URL for ${label}: "${safe}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserGuardError(
      "BROWSER_SCHEME_BLOCKED",
      `Disallowed URL scheme "${parsed.protocol}" for ${label}; only http: and https: are permitted.`,
    );
  }
  return safe;
}

/**
 * Checks whether a URL falls within the requested `allowedDomains` list.
 * - Empty `allowedDomains` permits any `http:` / `https:` URL.
 * - `about:blank` is always allowed as an internal containment page.
 * - Non-http(s) schemes are rejected when domain containment is active.
 */
export function isUrlAllowedByDomains(rawUrl: string, allowedDomains: string[]): boolean {
  if (allowedDomains.length === 0) return true;
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") return true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const hostWithPort = parsed.host.toLowerCase();

  for (const rawPattern of allowedDomains) {
    let pattern = rawPattern.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) continue;
    if (pattern.startsWith("http://") || pattern.startsWith("https://")) {
      try {
        pattern = new URL(pattern).host.toLowerCase();
      } catch {
        continue;
      }
    }
    if (pattern.startsWith("*.")) {
      const base = pattern.slice(2);
      if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
        return true;
      }
      continue;
    }
    if (pattern.startsWith(".")) {
      const base = pattern.slice(1);
      if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
        return true;
      }
      continue;
    }
    if (pattern.includes(":")) {
      if (hostWithPort === pattern) return true;
      continue;
    }
    if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

function assertAllowedDomain(rawUrl: string, allowedDomains: string[]): void {
  if (!isUrlAllowedByDomains(rawUrl, allowedDomains)) {
    throw new BrowserGuardError(
      "BROWSER_DOMAIN_BLOCKED",
      `URL "${redactBrowserUrl(rawUrl)}" is outside allowedDomains [${allowedDomains.join(", ")}]`,
    );
  }
}

function looksLikeBrowserUrl(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "about:blank" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}

function computeDirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += computeDirSizeBytes(full);
        } else if (entry.isFile()) {
          total += statSync(full).size;
        }
      } catch {
        // Ignore transient Chrome cache/lock files removed mid-walk
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/**
 * First-class Browser Engine bridge wrapping `vercel-labs/agent-browser`:
 * 1. **1 Profile = 1 Managed Chrome + Multi-Tab Lease Pool** (prevents SingletonLock conflicts)
 * 2. **Dual-Instance Isolation (`work`/`home`)**: `--session` hashed by `profilesDir` path + isolated flows dir
 * 3. **23 Structured Actions** with strict scheme/domain containment, non-flag guards, and secret redaction
 * 4. **Process-Tree Safe Execution**: `spawn` + `AbortSignal` + `killProcessTree` + `await close` + `sanitizeSubprocessEnv`
 * 5. **End-to-End Real `ack` Stream Proxy** (server-side loopback WS without Origin header;
 *    NEVER fabricates synthetic `ack` — only forwards frontend canvas-drawn `ack`!)
 * 6. **Chinese IME / Clipboard `insertText`** via native `agent-browser keyboard inserttext`
 * 7. **SSO Cookie Health Probe** (`healthy | expired | error`) + non-launching `listTabs` / `listProfiles`
 */
export class BrowserBridge {
  public static readonly DEFAULT_IDLE_LEASE_TTL_MS = DEFAULT_IDLE_LEASE_TTL_MS;

  private readonly explicitBinaryPath?: string;
  private readonly extraBinDirs: string[];
  private binaryPath: string | null;
  private readonly profilesDir: string;
  private readonly instanceHash: string;
  private readonly executor: BrowserCliExecutor;
  private readonly createStreamSocket: (url: string) => WebSocket;

  private readonly leases = new Map<string, InternalLease>();
  private readonly profileLeases = new Map<string, Set<string>>();
  private readonly profileTabCounters = new Map<string, number>();
  private readonly profileLocks = new Map<string, Promise<void>>();
  private readonly streams = new Map<string, ActiveStream>();
  private readonly lastSsoHealth = new Map<string, BrowserSsoHealth>();
  private readonly activeSessionAborts = new Map<string, Set<AbortController>>();
  private idleReaperTimer: ReturnType<typeof setInterval> | null = null;
  private tabCounter = 0;

  constructor(opts: BrowserBridgeOptions = {}) {
    this.explicitBinaryPath = opts.binaryPath;
    this.extraBinDirs = opts.extraBinDirs ?? [];
    this.binaryPath =
      opts.binaryPath !== undefined
        ? opts.binaryPath || null
        : resolveAgentBrowserBinary(this.extraBinDirs);
    this.profilesDir = resolve(opts.profilesDir ?? join(homedir(), ".nous", "browser-profiles"));
    this.instanceHash = createHash("sha256").update(this.profilesDir).digest("hex").slice(0, 8);
    this.createStreamSocket = opts.createStreamSocket ?? ((url) => new WebSocket(url));

    if (opts.executor) {
      this.executor = opts.executor;
    } else {
      this.executor = {
        run: (args, extraEnv, runOpts) => this.runAgentBrowserProcess(args, extraEnv, runOpts),
      };
    }
  }

  public get isAvailable(): boolean {
    if (this.binaryPath) return true;
    if (this.explicitBinaryPath !== undefined) return false;
    return Boolean(this.refreshBinaryPath());
  }

  /**
   * Re-probes for the `agent-browser` binary (useful after runtime `nous doctor --sync`).
   */
  public refreshBinaryPath(): string | null {
    if (this.explicitBinaryPath !== undefined) {
      this.binaryPath = this.explicitBinaryPath || null;
      return this.binaryPath;
    }
    this.binaryPath = resolveAgentBrowserBinary(this.extraBinDirs);
    return this.binaryPath;
  }

  /**
   * Deterministic `--session` name scoped by `profilesDir` hash so `work` and `home`
   * instances NEVER collide on the same agent-browser daemon socket (`AGENTS.md` §4.8).
   */
  public getSessionName(profileId: string): string {
    return `nous_${this.instanceHash}_${sanitizeSessionToken(profileId)}`;
  }

  public listLeases(profileId?: string): BrowserTabLease[] {
    const profileFilter = profileId ? sanitizeSessionToken(profileId) : undefined;
    const all = [...this.leases.values()];
    const filtered = profileFilter ? all.filter((l) => l.profileId === profileFilter) : all;
    return filtered.map((l) => this.toPublicLease(l));
  }

  public getStreamStats(profileId: string): {
    active: boolean;
    streamPort?: number;
    framesForwarded: number;
    acksForwarded: number;
  } {
    const key = sanitizeSessionToken(profileId);
    const s = this.streams.get(key);
    if (!s) return { active: false, framesForwarded: 0, acksForwarded: 0 };
    return {
      active: true,
      streamPort: s.streamPort,
      framesForwarded: s.framesForwarded,
      acksForwarded: s.acksForwarded,
    };
  }

  /**
   * Aborts all in-flight browser actions owned by `sessionId` (terminating subprocess trees cleanly).
   */
  public abortSessionActions(sessionId: string): void {
    const controllers = this.activeSessionAborts.get(sessionId);
    if (!controllers) return;
    for (const controller of [...controllers]) {
      controller.abort(new Error(`Session "${sessionId}" cancelled`));
    }
  }

  /**
   * Lists known browser profiles with active lease counts, stream state, cached SSO health,
   * and optional recursive disk size (`includeSize: false` by default to avoid walking Chrome Cache/).
   */
  public async listProfiles(
    options: { includeSize?: boolean } = {},
  ): Promise<BrowserListProfilesResult> {
    const includeSize = options.includeSize === true;
    const profileIds = new Set<string>();

    if (existsSync(this.profilesDir)) {
      try {
        for (const entry of readdirSync(this.profilesDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          profileIds.add(entry.name);
        }
      } catch {
        // Ignore directory read race
      }
    }

    for (const lease of this.leases.values()) {
      if (!lease.ephemeral) {
        profileIds.add(lease.profileId);
      }
    }
    for (const key of this.streams.keys()) {
      profileIds.add(key);
    }
    for (const key of this.lastSsoHealth.keys()) {
      profileIds.add(key);
    }

    const profiles: BrowserProfileSummary[] = [];
    for (const profileId of [...profileIds].sort()) {
      const profileDir = join(this.profilesDir, profileId);
      const activeLeases = [...this.leases.values()]
        .filter((l) => !l.ephemeral && l.profileId === profileId)
        .map((l) => this.toPublicLease(l));
      const streamActive = this.streams.has(profileId);
      const sso = this.lastSsoHealth.get(profileId) ?? null;

      let lastUsedAt: number | null = null;
      for (const l of activeLeases) {
        const ts = l.lastUsedAt ?? l.createdAt;
        if (lastUsedAt === null || ts > lastUsedAt) lastUsedAt = ts;
      }
      if (sso && (lastUsedAt === null || sso.checkedAt > lastUsedAt)) {
        lastUsedAt = sso.checkedAt;
      }
      let sizeBytes: number | null | undefined = undefined;
      if (existsSync(profileDir)) {
        try {
          const st = statSync(profileDir);
          const mtime = Math.trunc(st.mtimeMs);
          if (lastUsedAt === null || mtime > lastUsedAt) lastUsedAt = mtime;
        } catch {
          // ignore
        }
        if (includeSize) {
          sizeBytes = computeDirSizeBytes(profileDir);
        }
      } else if (includeSize) {
        sizeBytes = 0;
      }

      profiles.push({
        profileId,
        activeLeaseCount: activeLeases.length,
        streamActive,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        lastUsedAt,
        lastSsoHealth: sso,
        leases: activeLeases,
      });
    }

    return { profiles };
  }

  /**
   * Lists open tabs for a persistent profile WITHOUT cold-launching Chrome.
   * Probes daemon liveness via `get cdp-url --json` first, joins tabs with active leases,
   * and redacts URLs/titles.
   */
  public async listTabs(profileId: string): Promise<BrowserListTabsResult> {
    const profileKey = sanitizeSessionToken(profileId);
    const profileDir = join(this.profilesDir, profileKey);

    return this.withProfileLock(profileKey, async () => {
      const daemonRunning = await this.probeDaemonRunning(profileKey, profileDir);
      if (!daemonRunning) {
        return {
          profileId: profileKey,
          daemonRunning: false,
          tabs: [],
        };
      }

      const rawTabs = (await this.tryListRawTabs(profileKey, profileDir)) ?? [];
      const profileLeases = [...this.leases.values()].filter(
        (l) => !l.ephemeral && l.profileId === profileKey,
      );

      const tabs: BrowserTabInfo[] = rawTabs.map((raw, idx) => {
        const matched = profileLeases.find(
          (l) =>
            (raw.label && l.label === raw.label) ||
            (raw.targetId && l.targetId && l.targetId === raw.targetId),
        );
        return {
          tabId: raw.tabId || raw.targetId || `tab_${idx}`,
          ...(raw.targetId ? { targetId: raw.targetId } : {}),
          label: raw.label ?? null,
          ...(raw.title !== undefined ? { title: redactBrowserText(raw.title) } : {}),
          url: redactBrowserUrl(raw.url ?? "about:blank"),
          active: Boolean(raw.active),
          leaseId: matched?.leaseId ?? null,
          sessionId: matched?.sessionId ?? null,
          owner: matched ? matched.owner : "unmanaged",
        };
      });

      return {
        profileId: profileKey,
        daemonRunning: true,
        tabs,
      };
    });
  }

  /**
   * Releases leases idle for at least `maxIdleMs` (default 35m), strictly skipping profiles
   * with an active live stream (human takeover in progress).
   */
  public async reapIdleLeases(
    maxIdleMs = DEFAULT_IDLE_LEASE_TTL_MS,
    now = Date.now(),
  ): Promise<string[]> {
    const expiredIds: string[] = [];
    for (const lease of this.leases.values()) {
      if (this.streams.has(lease.profileId)) continue;
      const lastActive = lease.lastUsedAt ?? lease.createdAt;
      if (now - lastActive >= maxIdleMs) {
        expiredIds.push(lease.leaseId);
      }
    }

    const reaped: string[] = [];
    for (const leaseId of expiredIds) {
      const released = await this.releaseTabLease(leaseId, false).catch(() => false);
      if (released) {
        reaped.push(leaseId);
      }
    }
    return reaped;
  }

  public startIdleReaper(
    opts: { intervalMs?: number; maxIdleMs?: number } = {},
  ): void {
    this.stopIdleReaper();
    const intervalMs = Math.max(1_000, opts.intervalMs ?? DEFAULT_IDLE_REAPER_INTERVAL_MS);
    const maxIdleMs = Math.max(1_000, opts.maxIdleMs ?? DEFAULT_IDLE_LEASE_TTL_MS);
    this.idleReaperTimer = setInterval(() => {
      void this.reapIdleLeases(maxIdleMs).catch(() => undefined);
    }, intervalMs);
    this.idleReaperTimer.unref();
  }

  public stopIdleReaper(): void {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
  }

  /**
   * Acquires an isolated Tab lease inside a shared persistent Chrome profile (or a dedicated
   * ephemeral Chrome daemon when `ephemeral: true`).
   *
   * B2 Guarantee:
   * - Probes daemon liveness via non-launching `get cdp-url --json` before opening.
   * - When stopped: starts Chrome with `open -- about:blank`, captures the blank tab handle,
   *   opens `tab new --label <label> -- <startUrl>` (loads `startUrl` ONCE), closes ONLY
   *   that initial blank tab, and focuses `<label>`.
   * - When already running: skips `open about:blank` and opens `tab new` directly so existing
   *   active human/bot tabs are NEVER clobbered.
   */
  public async acquireTabLease(
    req: Omit<BrowserLeaseRequest, "allowedDomains"> & { allowedDomains?: string[] },
  ): Promise<BrowserTabLease> {
    const profileKey = sanitizeSessionToken(req.profileId);
    const startUrl =
      req.initialUrl === undefined || req.initialUrl === "about:blank"
        ? "about:blank"
        : assertSafeBrowserUrl("initialUrl", req.initialUrl, { allowAboutBlank: true });
    const allowedDomains = (req.allowedDomains ?? []).map((d) => d.trim()).filter(Boolean);
    if (startUrl !== "about:blank") {
      assertAllowedDomain(startUrl, allowedDomains);
    }

    const ephemeral = req.ephemeral === true;
    const leaseId = `lease_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const lockKey = ephemeral ? leaseId : profileKey;

    return this.withProfileLock(lockKey, async () => {
      this.tabCounter += 1;
      const label = makeTabLabel(this.tabCounter);
      const tabIndex = this.profileTabCounters.get(profileKey) ?? 0;
      this.profileTabCounters.set(profileKey, tabIndex + 1);
      const now = Date.now();

      let targetId: string | undefined;
      let sessionName: string;

      if (ephemeral) {
        sessionName = `nous_${this.instanceHash}_eph_${leaseId.replace(/^lease_/, "")}`;
        await this.runForEphemeral(sessionName, allowedDomains, ["open", "--", "about:blank"]);
        const initialTabs = await this.tryListRawTabsEphemeral(sessionName, allowedDomains);
        const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
        const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;

        await this.runForEphemeral(sessionName, allowedDomains, [
          "tab",
          "new",
          "--label",
          label,
          "--",
          startUrl,
        ]);
        if (blankTabHandle) {
          await this.runForEphemeral(sessionName, allowedDomains, [
            "tab",
            "close",
            blankTabHandle,
          ]).catch(() => undefined);
        }
        await this.runForEphemeral(sessionName, allowedDomains, ["tab", label]);

        const postTabs = await this.tryListRawTabsEphemeral(sessionName, allowedDomains);
        targetId = postTabs?.find((t) => t.label === label)?.targetId;

        if (allowedDomains.length > 0 && startUrl !== "about:blank") {
          const currentUrlRes = await this.runForEphemeral(sessionName, allowedDomains, [
            "get",
            "url",
          ]).catch(() => null);
          const actualUrl = currentUrlRes?.stdout.trim();
          if (actualUrl && looksLikeBrowserUrl(actualUrl) && !isUrlAllowedByDomains(actualUrl, allowedDomains)) {
            await this.runForEphemeral(sessionName, allowedDomains, ["close"]).catch(() => undefined);
            throw new BrowserGuardError(
              "BROWSER_DOMAIN_BLOCKED",
              `Initial navigation redirected to "${redactBrowserUrl(actualUrl)}" outside allowedDomains [${allowedDomains.join(", ")}]`,
            );
          }
        }
      } else {
        sessionName = this.getSessionName(profileKey);
        const profileDir = join(this.profilesDir, profileKey);
        mkdirSync(profileDir, { recursive: true });

        const daemonRunning = await this.probeDaemonRunning(profileKey, profileDir);
        if (!daemonRunning) {
          await this.runForProfile(profileKey, profileDir, ["open", "--", "about:blank"]);
          const initialTabs = await this.tryListRawTabs(profileKey, profileDir);
          const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
          const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;

          await this.runForProfile(profileKey, profileDir, [
            "tab",
            "new",
            "--label",
            label,
            "--",
            startUrl,
          ]);
          if (blankTabHandle) {
            await this.runForProfile(profileKey, profileDir, [
              "tab",
              "close",
              blankTabHandle,
            ]).catch(() => undefined);
          }
          await this.runForProfile(profileKey, profileDir, ["tab", label]);
        } else {
          await this.runForProfile(profileKey, profileDir, [
            "tab",
            "new",
            "--label",
            label,
            "--",
            startUrl,
          ]);
          await this.runForProfile(profileKey, profileDir, ["tab", label]);
        }

        const postTabs = await this.tryListRawTabs(profileKey, profileDir);
        targetId = postTabs?.find((t) => t.label === label)?.targetId;

        if (allowedDomains.length > 0 && startUrl !== "about:blank") {
          const currentUrlRes = await this.runForProfile(profileKey, profileDir, [
            "get",
            "url",
          ]).catch(() => null);
          const actualUrl = currentUrlRes?.stdout.trim();
          if (actualUrl && looksLikeBrowserUrl(actualUrl) && !isUrlAllowedByDomains(actualUrl, allowedDomains)) {
            await this.runForProfile(profileKey, profileDir, ["tab", "close", label]).catch(
              () => undefined,
            );
            throw new BrowserGuardError(
              "BROWSER_DOMAIN_BLOCKED",
              `Initial navigation redirected to "${redactBrowserUrl(actualUrl)}" outside allowedDomains [${allowedDomains.join(", ")}]`,
            );
          }
        }
      }

      const lease: InternalLease = {
        leaseId,
        profileId: profileKey,
        sessionId: req.sessionId,
        tabIndex,
        url: startUrl,
        createdAt: now,
        lastUsedAt: now,
        ...(targetId ? { targetId } : {}),
        owner: "bot",
        label,
        allowedDomains,
        ephemeral,
        sessionName,
      };
      this.leases.set(leaseId, lease);
      if (!ephemeral) {
        const existingSet = this.profileLeases.get(profileKey) ?? new Set<string>();
        existingSet.add(leaseId);
        this.profileLeases.set(profileKey, existingSet);
      }

      return this.toPublicLease(lease);
    });
  }

  /**
   * Executes one of the 23 structured `agent-browser` actions strictly on the leased tab,
   * with AbortSignal propagation, scheme/domain containment, and secret redaction.
   */
  public async executeAction(
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    opts: { signal?: AbortSignal } = {},
  ): Promise<BrowserActionResult> {
    const observe = params.observe ?? true;
    const delta = params.delta ?? false;
    const lease = this.leases.get(params.leaseId);
    if (!lease) {
      throw new Error(`Unknown or released browser tab lease: ${params.leaseId}`);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let sessionControllers = this.activeSessionAborts.get(lease.sessionId);
    if (!sessionControllers) {
      sessionControllers = new Set();
      this.activeSessionAborts.set(lease.sessionId, sessionControllers);
    }
    sessionControllers.add(controller);

    const lockKey = lease.ephemeral ? lease.leaseId : lease.profileId;

    try {
      return await this.withProfileLock(lockKey, async () => {
        if (controller.signal.aborted) {
          throw makeAbortError(controller.signal.reason);
        }
        // Re-check lease existence after acquiring lock in case it was released while waiting
        if (!this.leases.has(lease.leaseId)) {
          throw new Error(`Unknown or released browser tab lease: ${lease.leaseId}`);
        }

        lease.lastUsedAt = Date.now();
        const runOpts: BrowserCliRunOptions = { signal: controller.signal };

        // Focus this lease's dedicated tab before acting
        await this.runForLease(lease, ["tab", lease.label], runOpts);

        const needsDomainContainment =
          lease.allowedDomains.length > 0 && NAVIGATION_CAPABLE_ACTIONS.has(params.action);
        const preActionTabs = needsDomainContainment
          ? await this.tryListRawTabsForLease(lease, runOpts)
          : null;

        let args: string[];
        let screenshotTmpPath: string | null = null;
        let pendingUrlUpdate: string | null = null;

        switch (params.action) {
          // ---------- Navigation (5) ----------
          case "open": {
            if (!params.target) throw new Error("browser.action open requires `target` URL");
            const safeUrl = assertSafeBrowserUrl("open target URL", params.target);
            assertAllowedDomain(safeUrl, lease.allowedDomains);
            args = observe ? ["--observe", "open", "--", safeUrl] : ["open", "--", safeUrl];
            pendingUrlUpdate = safeUrl;
            break;
          }
          case "back": {
            args = observe ? ["--observe", "back"] : ["back"];
            break;
          }
          case "forward": {
            args = observe ? ["--observe", "forward"] : ["forward"];
            break;
          }
          case "reload": {
            args = observe ? ["--observe", "reload"] : ["reload"];
            break;
          }
          case "get_url": {
            args = ["get", "url"];
            break;
          }

          // ---------- Observation (6) ----------
          case "snapshot": {
            args = ["snapshot", "-i"];
            if (delta) args.push("--delta");
            const scopeSelector = params.selector ?? params.target;
            if (scopeSelector) {
              const safeSelector = assertNonFlagArg("snapshot selector", scopeSelector);
              args.push("-s", safeSelector);
            }
            break;
          }
          case "get_text": {
            const target = params.target ?? params.selector;
            if (!target) throw new Error("browser.action get_text requires `target` selector");
            const safeTarget = assertNonFlagArg("get_text target", target);
            // Verified live on agent-browser@0.45.1: `get text` does NOT accept `--`
            args = ["get", "text", safeTarget];
            break;
          }
          case "screenshot": {
            screenshotTmpPath = join(tmpdir(), `nous-shot-${randomUUID()}.jpg`);
            args = ["screenshot", "--screenshot-format", "jpeg", "--screenshot-quality", "75"];
            if (params.fullPage) args.push("--full");
            if (params.annotate) args.push("--annotate");
            args.push("--json", "--", screenshotTmpPath);
            break;
          }
          case "errors": {
            args = ["errors"];
            if (params.clear) args.push("--clear");
            args.push("--json");
            break;
          }
          case "console": {
            args = ["console"];
            if (params.clear) args.push("--clear");
            args.push("--json");
            break;
          }
          case "network": {
            args = ["network", "requests"];
            if (params.filter) {
              const safeFilter = assertNonFlagArg("network filter", params.filter);
              args.push("--filter", safeFilter);
            }
            if (params.clear) args.push("--clear");
            args.push("--json");
            break;
          }

          // ---------- Interaction (10) ----------
          case "click": {
            if (!params.target) throw new Error("browser.action click requires `target` ref/selector");
            const safeTarget = assertNonFlagArg("click target", params.target);
            args = observe ? ["--observe", "click", "--", safeTarget] : ["click", "--", safeTarget];
            break;
          }
          case "dblclick": {
            if (!params.target) throw new Error("browser.action dblclick requires `target` ref/selector");
            const safeTarget = assertNonFlagArg("dblclick target", params.target);
            args = observe
              ? ["--observe", "dblclick", "--", safeTarget]
              : ["dblclick", "--", safeTarget];
            break;
          }
          case "hover": {
            if (!params.target) throw new Error("browser.action hover requires `target` ref/selector");
            const safeTarget = assertNonFlagArg("hover target", params.target);
            args = observe ? ["--observe", "hover", "--", safeTarget] : ["hover", "--", safeTarget];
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
          case "insert_text": {
            args = ["keyboard", "inserttext", "--", params.value ?? ""];
            break;
          }
          case "press": {
            const key = params.value ?? params.target;
            if (!key) throw new Error("browser.action press requires `value` or `target` key name");
            const safeKey = assertNonFlagArg("press key", key);
            args = observe ? ["--observe", "press", "--", safeKey] : ["press", "--", safeKey];
            break;
          }
          case "select": {
            if (!params.target) throw new Error("browser.action select requires `target` selector");
            if (params.value === undefined) {
              throw new Error("browser.action select requires `value`");
            }
            const safeTarget = assertNonFlagArg("select target", params.target);
            const by = params.by ?? "value";
            // Verified live on agent-browser@0.45.1: `<selector>` MUST precede `--by`
            args = observe
              ? ["--observe", "select", safeTarget, "--by", by, "--", params.value]
              : ["select", safeTarget, "--by", by, "--", params.value];
            break;
          }
          case "scroll": {
            if (params.direction) {
              const amount = Math.max(1, Math.min(20_000, Math.trunc(params.amount ?? 500)));
              args = observe
                ? ["--observe", "scroll", params.direction, String(amount)]
                : ["scroll", params.direction, String(amount)];
              const scrollSel = params.selector ?? params.target;
              if (scrollSel) {
                const safeSel = assertNonFlagArg("scroll selector", scrollSel);
                args.push("--selector", safeSel);
              }
            } else {
              const target = params.target ?? params.selector;
              if (!target) {
                throw new Error(
                  "browser.action scroll requires either `direction` or `target`/`selector`",
                );
              }
              const safeTarget = assertNonFlagArg("scroll target", target);
              args = observe
                ? ["--observe", "scrollintoview", "--", safeTarget]
                : ["scrollintoview", "--", safeTarget];
            }
            break;
          }
          case "upload": {
            const target = params.target ?? params.selector;
            if (!target) throw new Error("browser.action upload requires `target` file input selector");
            if (!params.files || params.files.length === 0) {
              throw new Error("browser.action upload requires non-empty `files` array");
            }
            if (params.files.length > 10) {
              throw new Error("browser.action upload accepts at most 10 files");
            }
            const safeTarget = assertNonFlagArg("upload target", target);
            const validatedFiles = params.files.map((f) => assertNonFlagArg("upload file", f));
            // Verified live on agent-browser@0.45.1: `upload` does NOT accept `--`
            args = ["upload", safeTarget, ...validatedFiles];
            break;
          }
          case "wait": {
            const timeoutMs = Math.max(1, Math.min(30_000, Math.trunc(params.timeoutMs ?? 10_000)));
            runOpts.timeoutMs = Math.max(DEFAULT_CLI_TIMEOUT_MS, timeoutMs + 10_000);
            const mode =
              params.waitMode ??
              (params.loadState
                ? "load"
                : params.target || params.selector
                  ? "selector"
                  : undefined);
            if (!mode) {
              throw new Error(
                "browser.action wait requires `waitMode` (selector | text | url | load)",
              );
            }
            // Verified live on agent-browser@0.45.1: `--timeout` is a subcommand flag AFTER `wait`
            // NEVER support `--fn` (blocks arbitrary JS evaluation)
            switch (mode) {
              case "selector": {
                const sel = params.target ?? params.selector;
                if (!sel) throw new Error("browser.action wait(selector) requires `target` or `selector`");
                const safeSel = assertNonFlagArg("wait selector", sel);
                args = ["wait", safeSel];
                if (params.waitState) args.push("--state", params.waitState);
                args.push("--timeout", String(timeoutMs));
                break;
              }
              case "text": {
                if (!params.value) throw new Error("browser.action wait(text) requires `value`");
                const safeText = assertNonFlagArg("wait text", params.value);
                args = ["wait", "--text", safeText, "--timeout", String(timeoutMs)];
                break;
              }
              case "url": {
                const pattern = params.value ?? params.target;
                if (!pattern) throw new Error("browser.action wait(url) requires `value` or `target` pattern");
                const safePattern = assertNonFlagArg("wait url pattern", pattern);
                args = ["wait", "--url", safePattern, "--timeout", String(timeoutMs)];
                break;
              }
              case "load": {
                const loadState = params.loadState ?? "load";
                args = ["wait", "--load", loadState, "--timeout", String(timeoutMs)];
                break;
              }
            }
            break;
          }

          // ---------- Context (2) ----------
          case "frame": {
            const target = params.target ?? params.selector ?? "main";
            if (target === "main") {
              args = ["frame", "main"];
            } else {
              const safeTarget = assertNonFlagArg("frame target", target);
              args = ["frame", safeTarget];
            }
            break;
          }
          case "dialog": {
            const dialogAction = params.dialogAction ?? "status";
            if (dialogAction === "status") {
              args = ["dialog", "status", "--json"];
            } else {
              args = ["dialog", dialogAction];
              if (dialogAction === "accept" && params.value !== undefined) {
                args.push(assertNonFlagArg("dialog prompt value", params.value));
              }
            }
            break;
          }

          default: {
            const _exhaustive: never = params.action;
            throw new Error(`Unsupported browser action: ${String(_exhaustive)}`);
          }
        }

        try {
          const { stdout } = await this.runForLease(lease, args, runOpts);
          if (pendingUrlUpdate) {
            lease.url = pendingUrlUpdate;
          }

          if (needsDomainContainment) {
            await this.enforcePostActionDomainContainment(lease, preActionTabs, runOpts);
          }

          if (params.action === "screenshot" && screenshotTmpPath) {
            const parsedShot = tryParseJson(stdout);
            const unwrapped =
              parsedShot && typeof parsedShot === "object"
                ? ((parsedShot as { data?: { annotations?: unknown[] } }).data ??
                    (parsedShot as { annotations?: unknown[] }))
                : undefined;
            const annotations = Array.isArray(unwrapped?.annotations)
              ? unwrapped.annotations
              : undefined;

            if (!existsSync(screenshotTmpPath)) {
              throw new Error(`Browser screenshot file was not written to ${screenshotTmpPath}`);
            }
            const buf = readFileSync(screenshotTmpPath);
            if (buf.byteLength > MAX_SCREENSHOT_BYTES) {
              throw new Error(
                `Browser screenshot size (${buf.byteLength} bytes) exceeds 4 MiB limit`,
              );
            }
            const screenshot: BrowserScreenshotPayload = {
              mimeType: "image/jpeg",
              base64: buf.toString("base64"),
              byteSize: buf.byteLength,
              ...(annotations !== undefined ? { annotations } : {}),
            };
            const summaryOutput = JSON.stringify({
              mimeType: screenshot.mimeType,
              byteSize: screenshot.byteSize,
              ...(annotations !== undefined ? { annotations } : {}),
            });
            return {
              leaseId: lease.leaseId,
              action: params.action,
              output: summaryOutput,
              screenshot,
            };
          }

          if (params.action === "network") {
            const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 20)));
            const { projected, cleared } = this.projectNetworkRequests(stdout, limit);
            return {
              leaseId: lease.leaseId,
              action: params.action,
              output: JSON.stringify(
                cleared ? { cleared: true, requests: projected } : { requests: projected },
              ),
              networkRequests: projected,
            };
          }

          if (params.action === "get_url") {
            const rawUrl = stdout.trim();
            if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
              lease.url = rawUrl;
            }
            return {
              leaseId: lease.leaseId,
              action: params.action,
              output: redactBrowserUrl(rawUrl),
            };
          }

          const shouldRedactOutput =
            params.action === "snapshot" ||
            params.action === "get_text" ||
            params.action === "errors" ||
            params.action === "console" ||
            params.action === "dialog" ||
            observe;

          return {
            leaseId: lease.leaseId,
            action: params.action,
            output: shouldRedactOutput ? redactBrowserText(stdout) : stdout,
          };
        } catch (err) {
          if (params.action === "insert_text") {
            throw sanitizeInsertTextError(err, params.value ?? "");
          }
          throw err;
        } finally {
          if (screenshotTmpPath) {
            rmSync(screenshotTmpPath, { force: true });
          }
        }
      });
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      const set = this.activeSessionAborts.get(lease.sessionId);
      set?.delete(controller);
      if (set && set.size === 0) {
        this.activeSessionAborts.delete(lease.sessionId);
      }
    }
  }

  /**
   * Releases a single Tab lease (closing ONLY that tab for persistent profiles;
   * closes the dedicated ephemeral Chrome daemon for `ephemeral: true` leases).
   */
  public async releaseTabLease(leaseId: string, closeProfileIfLast = false): Promise<boolean> {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;

    const lockKey = lease.ephemeral ? lease.leaseId : lease.profileId;
    return this.withProfileLock(lockKey, async () => {
      if (!this.leases.has(leaseId)) return false;

      this.leases.delete(leaseId);

      if (lease.ephemeral) {
        await this.runForEphemeral(lease.sessionName, lease.allowedDomains, ["close"]).catch(
          () => undefined,
        );
        return true;
      }

      const profileDir = join(this.profilesDir, lease.profileId);
      const set = this.profileLeases.get(lease.profileId);
      set?.delete(leaseId);

      await this.runForProfile(lease.profileId, profileDir, ["tab", "close", lease.label]).catch(
        () => undefined,
      );

      if (closeProfileIfLast && (!set || set.size === 0)) {
        this.profileLeases.delete(lease.profileId);
        await this.stopStream(lease.profileId);
        await this.runForProfile(lease.profileId, profileDir, ["close"]).catch(() => undefined);
      }
      return true;
    });
  }

  /**
   * Lightweight SSO health check on a persistent profile: opens a temporary probe tab,
   * focuses it strictly inside `withProfileLock`, inspects URL/selector, caches the result
   * for `listProfiles()`, and releases the probe tab cleanly.
   */
  public async probeSsoHealth(params: BrowserSsoProbeParams): Promise<BrowserSsoHealth> {
    const profileKey = sanitizeSessionToken(params.profileId);
    const checkedAt = Date.now();

    let result: BrowserSsoHealth;
    try {
      const safeCheckUrl = assertSafeBrowserUrl("checkUrl", params.checkUrl);
      const lease = await this.acquireTabLease({
        profileId: profileKey,
        sessionId: `sso_probe_${checkedAt}`,
        initialUrl: safeCheckUrl,
        allowedDomains: [],
      });
      const internalLease = this.leases.get(lease.leaseId);

      try {
        const profileDir = join(this.profilesDir, profileKey);
        result = await this.withProfileLock(profileKey, async () => {
          if (internalLease) {
            await this.runForProfile(profileKey, profileDir, ["tab", internalLease.label]);
          }
          const urlRes = await this.runForProfile(profileKey, profileDir, ["get", "url"]);
          const rawUrl = urlRes.stdout.trim();
          const currentUrl = redactBrowserUrl(rawUrl);
          const lowerUrl = rawUrl.toLowerCase();
          const pattern = params.loginUrlPattern.toLowerCase();

          if (pattern && lowerUrl.includes(pattern)) {
            return {
              profileId: profileKey,
              status: "expired" as const,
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
                status: "expired" as const,
                currentUrl,
                checkedAt,
                detail: `Expected authenticated selector "${params.expectedSelector}" not present.`,
              };
            }
          }

          return {
            profileId: profileKey,
            status: "healthy" as const,
            currentUrl,
            checkedAt,
          };
        });
      } finally {
        await this.releaseTabLease(lease.leaseId, false);
      }
    } catch (err) {
      result = {
        profileId: profileKey,
        status: "error",
        checkedAt,
        detail: redactBrowserText(err instanceof Error ? err.message : String(err)),
      };
    }

    this.lastSsoHealth.set(profileKey, result);
    return result;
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

    // Register stream and attach listeners BEFORE awaiting open so immediate frame 1 and its ack never race
    this.streams.set(profileKey, active);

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

    try {
      await new Promise<void>((resolveOpen, rejectOpen) => {
        const timer = setTimeout(
          () => rejectOpen(new Error(`Timeout connecting to ${wsUrl}`)),
          8000,
        );
        ws.once("open", () => {
          clearTimeout(timer);
          resolveOpen();
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          rejectOpen(err);
        });
      });
    } catch (err) {
      if (this.streams.get(profileKey) === active) {
        this.streams.delete(profileKey);
      }
      ws.close();
      throw err;
    }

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
      try {
        await this.runForProfile(profileKey, profileDir, [
          "keyboard",
          "inserttext",
          "--",
          event.text,
        ]);
      } catch (err) {
        throw sanitizeInsertTextError(err, event.text);
      }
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
    this.stopIdleReaper();
    for (const sessionId of [...this.activeSessionAborts.keys()]) {
      this.abortSessionActions(sessionId);
    }
    for (const profileId of [...this.streams.keys()]) {
      await this.stopStream(profileId);
    }
    const profileIds = [...this.profileLeases.keys()];
    const ephemeralLeases = [...this.leases.values()].filter((l) => l.ephemeral);
    this.leases.clear();
    this.profileLeases.clear();
    for (const profileId of profileIds) {
      const profileDir = join(this.profilesDir, profileId);
      await this.runForProfile(profileId, profileDir, ["close"]).catch(() => undefined);
    }
    for (const eph of ephemeralLeases) {
      await this.runForEphemeral(eph.sessionName, eph.allowedDomains, ["close"]).catch(
        () => undefined,
      );
    }
  }

  private toPublicLease(lease: InternalLease): BrowserTabLease {
    return {
      leaseId: lease.leaseId,
      profileId: lease.profileId,
      sessionId: lease.sessionId,
      tabIndex: lease.tabIndex,
      ...(lease.url !== undefined ? { url: lease.url } : {}),
      createdAt: lease.createdAt,
      ...(lease.targetId !== undefined ? { targetId: lease.targetId } : {}),
      lastUsedAt: lease.lastUsedAt,
      owner: lease.owner,
    };
  }

  private async runAgentBrowserProcess(
    args: string[],
    extraEnv?: NodeJS.ProcessEnv,
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    if (runOpts?.signal?.aborted) {
      throw makeAbortError(runOpts.signal.reason);
    }

    const bin = this.binaryPath ?? this.refreshBinaryPath();
    if (!bin) {
      throw new Error(
        "agent-browser binary not found. Install agent-browser@0.45.1 or run `nous doctor`.",
      );
    }

    // Unwrap Windows npm/pnpm .cmd shims and direct .js entrypoints into `node <script>`
    // with `shell: false` so URLs with `&` never pass through cmd.exe and Windows never hits ENOEXEC.
    const resolved = unwrapWindowsCommandShim(bin, { rejectUnwrappedBatch: true });

    const sanitizedEnv = sanitizeSubprocessEnv(process.env, {
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
      AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
      AGENT_BROWSER_MAX_OUTPUT: "24000",
      AGENT_BROWSER_FLOWS_DIR: join(this.profilesDir, ".flows"),
      ...extraEnv,
    });
    if (!(extraEnv && "AGENT_BROWSER_ALLOWED_DOMAINS" in extraEnv)) {
      // Never leak an ambient AGENT_BROWSER_ALLOWED_DOMAINS into `--profile` launches
      delete sanitizedEnv.AGENT_BROWSER_ALLOWED_DOMAINS;
    }

    const timeoutMs = runOpts?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    const child = spawn(resolved.command, [...resolved.argsPrefix, ...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizedEnv,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let killPromise: Promise<void> | null = null;

    const triggerKill = () => {
      if (!killPromise && child.pid) {
        killPromise = killProcessTree(child.pid, 500);
      }
    };

    const append = (chunk: Buffer, kind: "stdout" | "stderr") => {
      if (kind === "stdout") {
        if (stdoutBytes < MAX_CLI_OUTPUT_BYTES) {
          const remaining = MAX_CLI_OUTPUT_BYTES - stdoutBytes;
          stdout += chunk.subarray(0, remaining).toString("utf-8");
          stdoutBytes += chunk.byteLength;
        }
      } else if (stderrBytes < MAX_CLI_OUTPUT_BYTES) {
        const remaining = MAX_CLI_OUTPUT_BYTES - stderrBytes;
        stderr += chunk.subarray(0, remaining).toString("utf-8");
        stderrBytes += chunk.byteLength;
      }
    };

    child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };
    runOpts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (runOpts?.signal?.aborted) {
      onAbort();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, timeoutMs);

    try {
      const { exitCode } = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
        (resolveClose, rejectClose) => {
          child.once("error", rejectClose);
          child.once("close", (code, sig) => resolveClose({ exitCode: code, signal: sig }));
        },
      );

      if (killPromise) {
        await killPromise;
      }

      if (aborted) {
        throw makeAbortError(runOpts?.signal?.reason);
      }
      if (timedOut) {
        throw new Error(`agent-browser command timed out after ${timeoutMs}ms`);
      }
      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${String(exitCode)}`;
        throw new Error(`agent-browser failed (${String(exitCode)}): ${detail}`);
      }

      return { stdout: stdout.trim(), stderr: stderr.trim() };
    } finally {
      clearTimeout(timer);
      runOpts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async probeDaemonRunning(
    profileKey: string,
    profileDir: string,
    runOpts?: BrowserCliRunOptions,
  ): Promise<boolean> {
    try {
      const { stdout } = await this.runForProfile(
        profileKey,
        profileDir,
        ["get", "cdp-url", "--json"],
        undefined,
        runOpts,
      );
      const parsed = tryParseJson(stdout);
      if (!parsed || typeof parsed !== "object") return false;
      const obj = parsed as { success?: boolean; data?: { cdpUrl?: unknown } | null; cdpUrl?: unknown };
      if (obj.success === false) return false;
      const cdpUrl = obj.data?.cdpUrl ?? obj.cdpUrl;
      return typeof cdpUrl === "string" && cdpUrl.length > 0;
    } catch {
      return false;
    }
  }

  private parseRawTabs(stdout: string): RawAgentBrowserTab[] | null {
    const parsed = tryParseJson(stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as {
      success?: boolean;
      data?: { tabs?: unknown } | null;
      tabs?: unknown;
    };
    if (obj.success === false) return null;
    const tabs = obj.data?.tabs ?? obj.tabs;
    if (!Array.isArray(tabs)) return null;
    return tabs.filter((t): t is RawAgentBrowserTab => Boolean(t && typeof t === "object"));
  }

  private async tryListRawTabs(
    profileKey: string,
    profileDir: string,
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    try {
      const { stdout } = await this.runForProfile(
        profileKey,
        profileDir,
        ["tab", "list", "--json"],
        undefined,
        runOpts,
      );
      return this.parseRawTabs(stdout);
    } catch {
      return null;
    }
  }

  private async tryListRawTabsEphemeral(
    sessionName: string,
    allowedDomains: string[],
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    try {
      const { stdout } = await this.runForEphemeral(
        sessionName,
        allowedDomains,
        ["tab", "list", "--json"],
        runOpts,
      );
      return this.parseRawTabs(stdout);
    } catch {
      return null;
    }
  }

  private async tryListRawTabsForLease(
    lease: InternalLease,
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    if (lease.ephemeral) {
      return this.tryListRawTabsEphemeral(lease.sessionName, lease.allowedDomains, runOpts);
    }
    return this.tryListRawTabs(lease.profileId, join(this.profilesDir, lease.profileId), runOpts);
  }

  private async enforcePostActionDomainContainment(
    lease: InternalLease,
    preActionTabs: RawAgentBrowserTab[] | null,
    runOpts?: BrowserCliRunOptions,
  ): Promise<void> {
    // 1. Check the leased tab's current URL after navigation/interaction
    const urlRes = await this.runForLease(lease, ["get", "url"], runOpts).catch(() => null);
    const currentUrl = urlRes?.stdout.trim();
    if (currentUrl && looksLikeBrowserUrl(currentUrl)) {
      if (!isUrlAllowedByDomains(currentUrl, lease.allowedDomains)) {
        await this.runForLease(lease, ["open", "--", "about:blank"], runOpts).catch(() => undefined);
        lease.url = "about:blank";
        throw new BrowserGuardError(
          "BROWSER_DOMAIN_BLOCKED",
          `Navigation to "${redactBrowserUrl(currentUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
        );
      }
      lease.url = currentUrl;
    }

    // 2. Detect & close any newly opened cross-origin popup tabs outside allowedDomains
    if (preActionTabs !== null) {
      const knownTabKeys = new Set<string>();
      for (const tab of preActionTabs) {
        if (tab.targetId) knownTabKeys.add(tab.targetId);
        if (tab.tabId) knownTabKeys.add(tab.tabId);
      }
      const knownLeaseLabels = new Set<string>(
        [...this.leases.values()]
          .filter((l) => l.sessionName === lease.sessionName)
          .map((l) => l.label),
      );

      const postActionTabs = (await this.tryListRawTabsForLease(lease, runOpts)) ?? [];
      for (const tab of postActionTabs) {
        const isKnown =
          (tab.targetId && knownTabKeys.has(tab.targetId)) ||
          (tab.tabId && knownTabKeys.has(tab.tabId)) ||
          (tab.label && knownLeaseLabels.has(tab.label));
        if (isKnown) continue;

        const tabUrl = (tab.url ?? "").trim();
        if (tabUrl && tabUrl !== "about:blank" && !isUrlAllowedByDomains(tabUrl, lease.allowedDomains)) {
          const handle = tab.targetId || tab.tabId || tab.label;
          if (handle) {
            await this.runForLease(lease, ["tab", "close", handle], runOpts).catch(() => undefined);
          }
          await this.runForLease(lease, ["tab", lease.label], runOpts).catch(() => undefined);
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Popup tab "${redactBrowserUrl(tabUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
          );
        }
      }
    }
  }

  private projectNetworkRequests(
    stdout: string,
    limit: number,
  ): { projected: BrowserNetworkRequestSummary[]; cleared: boolean } {
    const parsed = tryParseJson(stdout);
    if (!parsed || typeof parsed !== "object") {
      return { projected: [], cleared: false };
    }
    const envelope = parsed as {
      data?: { requests?: unknown; cleared?: boolean };
      requests?: unknown;
      cleared?: boolean;
    };
    const data = envelope.data ?? envelope;
    const cleared = data.cleared === true;
    const rawList = Array.isArray(data.requests) ? (data.requests as RawNetworkRequest[]) : [];
    const sliced = rawList.slice(-limit);
    const projected: BrowserNetworkRequestSummary[] = [];

    for (let i = 0; i < sliced.length; i++) {
      const req = sliced[i];
      if (!req || typeof req !== "object") continue;
      const status =
        typeof req.status === "number" && Number.isFinite(req.status) && req.status >= 0
          ? Math.trunc(req.status)
          : null;
      const durationMs =
        typeof req.durationMs === "number" && Number.isFinite(req.durationMs) && req.durationMs >= 0
          ? req.durationMs
          : null;
      const candidate = {
        id: String(req.requestId ?? req.id ?? `req_${i}`),
        method: String(req.method || "GET"),
        url: redactBrowserUrl(String(req.url ?? "")),
        ...(status !== null ? { status } : {}),
        ...(typeof req.resourceType === "string" ? { resourceType: req.resourceType } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(typeof req.failed === "boolean"
          ? { failed: req.failed }
          : status !== null && status >= 400
            ? { failed: true }
            : {}),
      };
      projected.push(BrowserNetworkRequestSummarySchema.parse(candidate));
    }

    return { projected, cleared };
  }

  private async getStreamStatus(
    profileKey: string,
    profileDir: string,
  ): Promise<{ enabled?: boolean; port?: number }> {
    const { stdout } = await this.runForProfile(profileKey, profileDir, [
      "stream",
      "status",
      "--json",
    ]);
    return unwrapAgentBrowserJson<{ enabled?: boolean; port?: number }>(stdout);
  }

  private async runForProfile(
    profileKey: string,
    profileDir: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    // STRICT: NEVER pass --allowed-domains or AGENT_BROWSER_ALLOWED_DOMAINS with --profile!
    const sessionName = this.getSessionName(profileKey);
    return this.executor.run(
      ["--session", sessionName, "--profile", profileDir, ...args],
      env,
      runOpts,
    );
  }

  private async runForEphemeral(
    sessionName: string,
    allowedDomains: string[],
    args: string[],
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    const prefix = ["--session", sessionName];
    if (allowedDomains.length > 0) {
      prefix.push("--allowed-domains", allowedDomains.join(","));
    }
    return this.executor.run([...prefix, ...args], undefined, runOpts);
  }

  private async runForLease(
    lease: InternalLease,
    args: string[],
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    if (lease.ephemeral) {
      return this.runForEphemeral(lease.sessionName, lease.allowedDomains, args, runOpts);
    }
    const profileDir = join(this.profilesDir, lease.profileId);
    return this.runForProfile(lease.profileId, profileDir, args, undefined, runOpts);
  }

  private async withProfileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    this.profileLocks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.profileLocks.get(lockKey) === tail) {
        this.profileLocks.delete(lockKey);
      }
    }
  }
}
