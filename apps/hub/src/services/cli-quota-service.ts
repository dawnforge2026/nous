import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { redactSecrets } from "@nous/knowledge";
import { computeQuotaAccountFingerprint, probeCustomQuotaProvider } from "@nous/node-runtimes";
import {
  CliUpdateResultSchema,
  CustomQuotaProviderConfigSchema,
  CustomQuotaProviderUpsertSchema,
  HUB_QUOTA_NODE_ID,
  NodeCliVersionsReportSchema,
  NodeProviderQuotaReportSchema,
  ProviderQuotaPolicySchema,
  type AcpExtensionEventPayload,
  type CliUpdateResult,
  type CliVersionEntry,
  type CustomQuotaProviderConfig,
  type CustomQuotaProviderUpsert,
  type CustomQuotaProviderView,
  type FleetCliVersionsResponse,
  type NodeCliVersionsReport,
  type Platform,
  type ProviderQuotaNodeStatus,
  type ProviderQuotaPolicy,
  type ProviderQuotaReading,
  type ProviderQuotaResponse,
  type QuotaWindow,
} from "@nous/protocol";
import {
  deleteProviderQuotaSnapshotsByProvider,
  GuardrailError,
  loadProviderQuotaSnapshots,
  upsertProviderQuotaSnapshot,
  type NodeRecord,
} from "@nous/core-engine";
import type { HubContext } from "../context.js";
import { NodeRpcError } from "../desktop-cua-helpers.js";
import { assertSafeOutboundUrl } from "../utils/outbound-url.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

export const RELEASE_CACHE_TTL_MS = 15 * 60_000;
export const RELEASE_FETCH_TIMEOUT_MS = 10_000;
export const QUOTA_FRESHNESS_TTL_MS = 5 * 60_000;
export const QUOTA_MIN_MANUAL_GUARD_MS = 60_000;
export const QUOTA_STALE_VALID_TTL_MS = 30 * 60_000;
export const QUOTA_STALE_RATE_LIMITED_TTL_MS = 24 * 60 * 60_000;
export const QUOTA_BACKGROUND_MIN_INTERVAL_MS = 15 * 60_000;

export const CLAUDE_429_BACKOFF_SCHEDULE_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
] as const;

const POLICY_META_KEY = "provider_quota_policy";
const CUSTOM_PROVIDERS_META_KEY = "custom_quota_providers_v1";
const MAX_CUSTOM_QUOTA_PROVIDERS = 32;

const SENSITIVE_HEADER_KEY_RE =
  /^(?:proxy-)?authorization$|^cookie$|^set-cookie$|token|api[-_]?key|secret|password|credential/i;

const FORBIDDEN_TOKEN_PATH_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".git",
]);

const FORBIDDEN_TOKEN_BASENAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  "shadow",
  "passwd",
  "sudoers",
  "master.passwd",
  "credentials.env",
  "profile.json",
  "hub.sqlite",
  "hub.sqlite-wal",
  "hub.sqlite-shm",
  "hub-relay-ed25519.pem",
  "node-ed25519.pem",
]);

const FORBIDDEN_TOKEN_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".sqlite",
  ".sqlite3",
  ".sqlite-wal",
  ".sqlite-shm",
  ".db",
  ".db-wal",
  ".db-shm",
]);

const FORBIDDEN_POSIX_SYSTEM_ROOTS = [
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/var/run",
  "/run",
  "/var/db",
  "/private/var/db",
  "/system",
  "/usr",
  "/bin",
  "/sbin",
];

function canonicalizePathPreservingMissingTail(inputPath: string): string {
  const abs = resolve(inputPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor);
      return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    tail.push(basename(cursor));
    cursor = parent;
  }
}

function isUnderCanonicalDir(candidate: string, allowedDir: string): boolean {
  const isWin = process.platform === "win32";
  const normCand = isWin ? candidate.toLowerCase() : candidate;
  const normDir = (isWin ? allowedDir.toLowerCase() : allowedDir).replace(/[\\/]+$/, "");
  if (!normDir) return false;
  return normCand.startsWith(`${normDir}${sep}`);
}

function isForbiddenSystemOrSensitivePath(rawOrCanonical: string): string | null {
  const normalizedSlashes = rawOrCanonical.replace(/\\/g, "/");
  const lowerPath = normalizedSlashes.toLowerCase();

  for (const root of FORBIDDEN_POSIX_SYSTEM_ROOTS) {
    if (lowerPath === root || lowerPath.startsWith(`${root}/`)) {
      return `sensitive system directory "${root}"`;
    }
  }
  if (/^[a-z]:\/(?:windows|program files(?: \(x86\))?)(?:\/|$)/i.test(lowerPath)) {
    return "sensitive Windows system directory";
  }

  const segments = normalizedSlashes
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const seg of segments) {
    if (FORBIDDEN_TOKEN_PATH_SEGMENTS.has(seg)) {
      return `sensitive directory segment "${seg}"`;
    }
  }
  const base = segments[segments.length - 1] ?? "";
  if (FORBIDDEN_TOKEN_BASENAMES.has(base)) {
    return `sensitive file "${base}"`;
  }
  const ext = extname(base).toLowerCase();
  if (ext && FORBIDDEN_TOKEN_EXTENSIONS.has(ext)) {
    return `sensitive file extension "${ext}"`;
  }
  return null;
}

function isAllowedRemoteNodeTokenPath(rawPath: string): boolean {
  const norm = rawPath.replace(/\\/g, "/");
  // Allow ~/(.nous|.nous-profiles|.config|.local/share/nous|Library/Application Support/nous)/...
  if (
    /^~\/(?:\.nous|\.nous-profiles|\.config|\.local\/share\/nous|library\/application support\/nous)\/.+/i.test(
      norm,
    )
  ) {
    return true;
  }
  // Allow POSIX user config/profile directories: /home/<user>/... or /Users/<user>/...
  if (
    /^\/(?:home|users)\/[^/]+\/(?:\.nous|\.nous-profiles|\.config|\.local\/share\/nous|library\/application support\/nous)\/.+/i.test(
      norm,
    )
  ) {
    return true;
  }
  // Allow Windows user config/profile directories: C:/Users/<user>/(.nous|.nous-profiles|.config|AppData/(Roaming|Local)/nous)/...
  if (
    /^[a-z]:\/users\/[^/]+\/(?:\.nous|\.nous-profiles|\.config|appdata\/(?:roaming|local)\/nous)\/.+/i.test(
      norm,
    )
  ) {
    return true;
  }
  return false;
}

function buildDefaultAllowedTokenDirs(): string[] {
  const home = homedir();
  const candidates: Array<string | undefined> = [
    join(home, ".nous"),
    join(home, ".nous-profiles"),
    join(home, ".config"),
    join(home, ".local", "share", "nous"),
    join(home, "Library", "Application Support", "nous"),
    join(home, "Library", "Application Support", "Nous"),
    process.env.XDG_CONFIG_HOME?.trim() || undefined,
    process.env.NOUS_PROFILES_DIR?.trim() || undefined,
    process.env.NOUS_HOME?.trim() || undefined,
    process.env.NOUS_CONFIG_DIR?.trim() || undefined,
    process.env.APPDATA?.trim() ? join(process.env.APPDATA.trim(), "nous") : undefined,
    process.env.LOCALAPPDATA?.trim() ? join(process.env.LOCALAPPDATA.trim(), "nous") : undefined,
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (!dir || !isAbsolute(dir)) continue;
    const canonical = canonicalizePathPreservingMissingTail(dir);
    if (!canonical || canonical === "/" || /^[a-zA-Z]:\\?$/.test(canonical)) continue;
    if (isForbiddenSystemOrSensitivePath(canonical)) continue;
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(canonical);
    }
  }
  return out;
}

const HUB_QUOTA_NODE_STUB = {
  id: HUB_QUOTA_NODE_ID,
  name: "Hub",
} as Pick<NodeRecord, "id" | "name">;

export function maskSecretFilePath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/");
  if (!normalized) return "***";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "***";
  const base = parts[parts.length - 1]!;
  return `.../${base}`;
}

/**
 * Produces a client-safe redacted view of a CustomQuotaProviderConfig.
 * Raw auth token file paths and sensitive header values are NEVER exposed.
 */
export function toCustomQuotaProviderView(
  cfg: CustomQuotaProviderConfig,
): CustomQuotaProviderView {
  if (cfg.kind === "command") {
    return {
      id: cfg.id,
      displayName: cfg.displayName,
      enabled: cfg.enabled,
      scope: cfg.scope,
      ...(cfg.nodeId ? { nodeId: cfg.nodeId } : {}),
      kind: "command",
      command: cfg.command,
      args: cfg.args.map((a) => redactSecrets(a)),
      timeoutMs: cfg.timeoutMs,
    };
  }

  const redactedHeaderNames: string[] = [];
  let safeHeaders: Record<string, string> | undefined;
  if (cfg.headers && Object.keys(cfg.headers).length > 0) {
    safeHeaders = {};
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (SENSITIVE_HEADER_KEY_RE.test(k)) {
        safeHeaders[k] = "[REDACTED]";
        redactedHeaderNames.push(k);
      } else {
        const cleaned = redactSecrets(v);
        safeHeaders[k] = cleaned;
        if (cleaned !== v) {
          redactedHeaderNames.push(k);
        }
      }
    }
  }

  const safeAuth = cfg.auth
    ? {
        type: cfg.auth.type,
        ...(cfg.auth.headerName ? { headerName: cfg.auth.headerName } : {}),
        hasTokenFile: Boolean(cfg.auth.tokenFilePath),
        ...(cfg.auth.tokenFilePath
          ? { tokenFilePathMasked: maskSecretFilePath(cfg.auth.tokenFilePath) }
          : {}),
      }
    : undefined;

  return {
    id: cfg.id,
    displayName: cfg.displayName,
    enabled: cfg.enabled,
    scope: cfg.scope,
    ...(cfg.nodeId ? { nodeId: cfg.nodeId } : {}),
    kind: "http_json",
    url: cfg.url,
    method: cfg.method,
    ...(safeHeaders ? { headers: safeHeaders } : {}),
    redactedHeaderNames,
    ...(cfg.body !== undefined ? { body: redactSecrets(cfg.body) } : {}),
    ...(safeAuth ? { auth: safeAuth } : {}),
    timeoutMs: cfg.timeoutMs,
    responseFormat: cfg.responseFormat,
    ...(cfg.fieldMap ? { fieldMap: cfg.fieldMap } : {}),
  };
}

const METHOD_NOT_FOUND_RE =
  /method_not_found|unknown\s+(?:rpc\s+)?method|unsupported\s+(?:rpc\s+)?method|not\s+implemented/i;

export class CliQuotaHttpError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 501 | 502 | 503 | 504,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CliQuotaHttpError";
  }
}

interface ReleaseLookupResult {
  version: string | null;
  error: string | null;
  fetchedAt: number;
}

interface QuotaCacheRecord {
  lastValid: ProviderQuotaReading | null;
  latest: ProviderQuotaReading;
  consecutive429s: number;
  cooldownUntilMs: number | null;
  authCircuitOpen: boolean;
  failedCredentialFingerprint: string | null;
}

export interface HubCliQuotaServiceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  jitter?: () => number;
  initialPolicy?: Partial<ProviderQuotaPolicy>;
  backgroundRefreshIntervalMs?: number;
  allowedTokenDirs?: string[];
  hubInternalPaths?: string[];
}

function extractSemver(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^rust-v/i, "").replace(/^v(?=\d)/i, "");
  const m = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\b/.exec(cleaned);
  return m?.[1] ?? null;
}

function compareSemverSafe(a: string | null | undefined, b: string | null | undefined): number | null {
  const sa = extractSemver(a);
  const sb = extractSemver(b);
  if (!sa || !sb) return null;
  const [ca = "", pa = ""] = sa.split("-", 2);
  const [cb = "", pb = ""] = sb.split("-", 2);
  const na = ca.split(".").map((n) => Number.parseInt(n, 10));
  const nb = cb.split(".").map((n) => Number.parseInt(n, 10));
  if (na.length !== 3 || nb.length !== 3) return null;
  for (let i = 0; i < 3; i++) {
    if (na[i]! !== nb[i]!) return na[i]! < nb[i]! ? -1 : 1;
  }
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

export function resolveAgyManifestTarget(
  platform: Platform,
  arch: "x64" | "arm64",
  libc?: "glibc" | "musl",
): string {
  const osPart = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : "linux";
  const archPart = arch === "arm64" ? "arm64" : "amd64";
  if (osPart === "linux" && archPart === "amd64" && libc === "musl") {
    return "linux_amd64_musl";
  }
  return `${osPart}_${archPart}`;
}

export function resolveLatestReleaseLookupSpec(
  entry: CliVersionEntry,
  platform: Platform,
  arch: "x64" | "arm64",
  libc?: "glibc" | "musl",
): { url: string; parser: "agy_manifest" | "brew_cask" | "npm_latest" | "claude_latest" | "github_codex" } | null {
  if (!entry.installed) return null;

  if (entry.id === "agy") {
    const target = resolveAgyManifestTarget(platform, arch, libc);
    return {
      url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${target}.json`,
      parser: "agy_manifest",
    };
  }

  if (entry.id === "claude") {
    if (entry.installSource === "homebrew_cask") {
      const cask = encodeURIComponent(entry.caskName || "claude-code");
      return { url: `https://formulae.brew.sh/api/cask/${cask}.json`, parser: "brew_cask" };
    }
    if (entry.installSource === "npm_global") {
      return {
        url: "https://registry.npmjs.org/%40anthropic-ai%2Fclaude-code/latest",
        parser: "npm_latest",
      };
    }
    return {
      url: "https://downloads.claude.ai/claude-code-releases/latest",
      parser: "claude_latest",
    };
  }

  if (entry.id === "codex") {
    if (entry.installSource === "homebrew_cask") {
      const cask = encodeURIComponent(entry.caskName || "codex");
      return { url: `https://formulae.brew.sh/api/cask/${cask}.json`, parser: "brew_cask" };
    }
    if (entry.installSource === "npm_global") {
      return {
        url: "https://registry.npmjs.org/%40openai%2Fcodex/latest",
        parser: "npm_latest",
      };
    }
    return {
      url: "https://api.github.com/repos/openai/codex/releases/latest",
      parser: "github_codex",
    };
  }

  if (entry.id === "claude-agent-acp") {
    return {
      url: "https://registry.npmjs.org/%40agentclientprotocol%2Fclaude-agent-acp/latest",
      parser: "npm_latest",
    };
  }

  if (entry.id === "codex-acp") {
    return {
      url: "https://registry.npmjs.org/%40agentclientprotocol%2Fcodex-acp/latest",
      parser: "npm_latest",
    };
  }

  if (entry.id === "nous-pi-acp" || entry.id === "pi") {
    return {
      url: "https://registry.npmjs.org/%40earendil-works%2Fpi-coding-agent/latest",
      parser: "npm_latest",
    };
  }

  return null;
}

function normalizeQuotaProviderId(raw: string | undefined): string {
  const low = (raw ?? "").trim().toLowerCase();
  if (low === "agy" || low === "agy-acp" || low === "antigravity") return "antigravity";
  if (low === "codex" || low === "codex-acp") return "codex";
  if (
    low === "claude" ||
    low === "claude-acp" ||
    low === "claude-code" ||
    low === "claude-code-acp" ||
    low === "claude-agent-acp"
  ) {
    return "claude";
  }
  return low || "unknown";
}

function providerDisplayName(provider: string): string {
  if (provider === "antigravity") return "Antigravity";
  if (provider === "codex") return "Codex";
  if (provider === "claude") return "Claude";
  return provider;
}

function matchingSessionProvidersForCli(cli: string): Set<string> {
  const key = cli.trim().toLowerCase();
  if (key === "agy") return new Set(["agy", "agy-acp", "antigravity"]);
  if (key === "claude" || key === "claude-agent-acp" || key === "claude-code-acp" || key === "claude-acp") {
    return new Set(["claude", "claude-acp", "claude-code", "claude-code-acp", "claude-agent-acp"]);
  }
  if (key === "codex" || key === "codex-acp") {
    return new Set(["codex", "codex-acp"]);
  }
  if (key === "pi" || key === "pi-acp" || key === "nous-pi-acp") {
    return new Set(["pi", "pi-acp", "nous-pi-acp"]);
  }
  return new Set([key]);
}

function isUnsupportedRpcError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (METHOD_NOT_FOUND_RE.test(msg)) return true;
  if (err instanceof NodeRpcError && err.rpcCode === -32601) return true;
  return false;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function parseResetTimestamp(raw: string | number | undefined): { iso: string | null; ms: number | null } {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
    return { iso: raw.trim(), ms: null };
  }
  return { iso: null, ms: null };
}

/**
 * Hub-side service managing:
 * 1. Public CLI release metadata cache (15m TTL + in-flight coalescing + offline graceful degradation)
 * 2. Cross-node CLI version audit & owner-only busy-guarded native updates
 * 3. Account-safe Provider Plan Quota aggregation:
 *    - Safe native CLI/RPC snapshots (`antigravity`, `codex`) with 5m freshness TTL & gentle >=15m UI-only background refresh
 *    - Passive ACP `quota_status` session readings (default for `claude`, zero extra HTTP requests)
 *    - Opt-in manual-only Claude OAuth checks (default OFF, never background-polled, 60s guard,
 *      429 exponential backoff 5m->15m->30m->60m + jitter + Retry-After, 401/403 circuit-open hold until credential change)
 *    - Stale-while-error preservation (30m transient / 24h rate-limited)
 */
export class HubCliQuotaService {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly jitter: () => number;
  private readonly releaseCache = new Map<string, ReleaseLookupResult>();
  private readonly releaseInFlight = new Map<string, Promise<ReleaseLookupResult>>();
  private readonly nodeCliVersionsCache = new Map<string, NodeCliVersionsReport>();
  private readonly cliUpdateInFlight = new Set<string>();
  private readonly quotaCache = new Map<string, QuotaCacheRecord>();
  private readonly quotaInFlight = new Map<string, Promise<void>>();
  private readonly nodeQuotaStatus = new Map<string, ProviderQuotaNodeStatus>();
  private readonly nodeProbeLatencyMs = new Map<string, number>();
  private readonly nodeLastSafeAllProbeAt = new Map<string, number>();
  private customProviders: CustomQuotaProviderConfig[] = [];
  private policy: ProviderQuotaPolicy;
  private backgroundTimer: NodeJS.Timeout | null = null;
  private readonly backgroundIntervalMs: number;
  private readonly extraAllowedTokenDirs: string[];
  private readonly hubInternalPaths: string[];

  constructor(
    private readonly ctx: HubContext,
    opts: HubCliQuotaServiceOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.jitter = opts.jitter ?? Math.random;
    this.policy = this.loadPersistedPolicy(opts.initialPolicy);
    this.customProviders = this.loadPersistedCustomProviders();
    this.hydrateQuotaCacheFromDb();
    this.backgroundIntervalMs =
      opts.backgroundRefreshIntervalMs === 0
        ? 0
        : Math.max(
            QUOTA_BACKGROUND_MIN_INTERVAL_MS,
            opts.backgroundRefreshIntervalMs ?? this.policy.backgroundRefreshMinIntervalMs,
          );
    this.extraAllowedTokenDirs = (opts.allowedTokenDirs ?? [])
      .filter((d) => typeof d === "string" && d.trim().length > 0 && isAbsolute(d.trim()))
      .map((d) => canonicalizePathPreservingMissingTail(d.trim()))
      .filter((d) => d !== "/" && !/^[a-zA-Z]:\\?$/.test(d) && !isForbiddenSystemOrSensitivePath(d));
    this.hubInternalPaths = (opts.hubInternalPaths ?? [])
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => canonicalizePathPreservingMissingTail(p.trim()));
  }

  private hydrateQuotaCacheFromDb(): void {
    try {
      const persisted = loadProviderQuotaSnapshots(this.ctx.coreDb.db);
      for (const snap of persisted) {
        const provider = normalizeQuotaProviderId(snap.provider);
        const key = this.quotaKey(snap.nodeId, provider);
        const fp = this.resolveEffectiveAccountFingerprint({
          ...snap.reading,
          provider,
        });
        const reading: ProviderQuotaReading = {
          ...snap.reading,
          nodeId: snap.nodeId,
          provider,
          ...(fp ? { accountFingerprint: fp } : {}),
        };
        this.quotaCache.set(key, {
          lastValid: reading.status === "ok" ? reading : null,
          latest: reading,
          consecutive429s: 0,
          cooldownUntilMs: reading.cooldownUntilMs ?? null,
          authCircuitOpen: false,
          failedCredentialFingerprint: null,
        });
      }
    } catch {
      // Best-effort hydration on startup
    }
  }

  private persistQuotaSnapshotSafe(reading: ProviderQuotaReading): void {
    try {
      upsertProviderQuotaSnapshot(this.ctx.coreDb.db, reading, this.now());
    } catch {
      // Best-effort persistence (ignore DB closed during teardown)
    }
  }

  private resolveEffectiveAccountFingerprint(reading: ProviderQuotaReading): string | null {
    if (
      typeof reading.accountFingerprint === "string" &&
      /^[a-f0-9]{16,64}$/.test(reading.accountFingerprint)
    ) {
      return reading.accountFingerprint;
    }
    if (reading.status !== "ok") {
      return null;
    }
    return computeQuotaAccountFingerprint({
      provider: reading.provider,
      planType: reading.planType,
      windows: reading.windows,
      buckets: reading.buckets,
    });
  }

  private broadcastQuotaUpdated(nodeIds: string[]): void {
    try {
      this.ctx.broadcastUi({
        scope: "system",
        event: {
          type: "provider_quota_updated",
          generatedAt: this.now(),
          nodeIds,
        },
      });
    } catch {
      // Best-effort UI notification
    }
  }

  private validateCustomProviderSecurity(cfg: CustomQuotaProviderConfig): void {
    if (cfg.kind !== "http_json") return;
    try {
      assertSafeOutboundUrl(cfg.url, {
        networkBoundary: this.ctx.networkBoundary,
        label: "Custom quota provider URL",
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        throw new CliQuotaHttpError(400, err.code, err.message);
      }
      throw err;
    }

    const tokenPath = cfg.auth?.tokenFilePath;
    if (tokenPath !== undefined && tokenPath.length > 0) {
      this.validateTokenFilePath(tokenPath, cfg.scope);
    }
  }

  private validateTokenFilePath(rawTokenPath: string, scope: "hub" | "node"): void {
    const trimmed = rawTokenPath.trim();
    if (!trimmed) {
      throw new CliQuotaHttpError(400, "INVALID_TOKEN_FILE_PATH", "auth.tokenFilePath must not be empty");
    }
    if (trimmed.includes("\0") || /[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must not contain NUL bytes or control characters",
      );
    }
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must not contain '..' path traversal segments",
      );
    }

    const rawForbidden = isForbiddenSystemOrSensitivePath(trimmed);
    if (rawForbidden) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        `auth.tokenFilePath is blocked (${rawForbidden})`,
      );
    }

    const allowedDirs = [...buildDefaultAllowedTokenDirs(), ...this.extraAllowedTokenDirs];

    if (scope === "node") {
      const isTilde = /^~[\\/]/.test(trimmed);
      const isAbsAnyOs = trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
      if (!isTilde && !isAbsAnyOs) {
        throw new CliQuotaHttpError(
          400,
          "INVALID_TOKEN_FILE_PATH",
          "auth.tokenFilePath must be an absolute path or start with '~/'",
        );
      }
      const matchesExplicitDir =
        isAbsolute(trimmed) &&
        allowedDirs.some((dir) =>
          isUnderCanonicalDir(canonicalizePathPreservingMissingTail(trimmed), dir),
        );
      if (!isAllowedRemoteNodeTokenPath(trimmed) && !matchesExplicitDir) {
        throw new CliQuotaHttpError(
          400,
          "INVALID_TOKEN_FILE_PATH",
          "auth.tokenFilePath must reside under an allowed user config or Nous profile secrets directory",
        );
      }
      return;
    }

    // Hub-scoped token file: expand ~/, canonicalize via realpathSync, verify containment and regular file type
    const expanded = /^~[\\/]/.test(trimmed)
      ? join(homedir(), trimmed.slice(2))
      : trimmed;
    if (!isAbsolute(expanded)) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must be an absolute path or start with '~/'",
      );
    }

    const canonical = canonicalizePathPreservingMissingTail(expanded);
    const canonicalForbidden = isForbiddenSystemOrSensitivePath(canonical);
    if (canonicalForbidden) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        `auth.tokenFilePath resolves to a blocked location (${canonicalForbidden})`,
      );
    }

    const isWin = process.platform === "win32";
    const normCand = isWin ? canonical.toLowerCase() : canonical;
    for (const internal of this.hubInternalPaths) {
      const normInt = (isWin ? internal.toLowerCase() : internal).replace(/[\\/]+$/, "");
      if (normCand === normInt || normCand.startsWith(`${normInt}${sep}`)) {
        throw new CliQuotaHttpError(
          400,
          "INVALID_TOKEN_FILE_PATH",
          "auth.tokenFilePath must not reference Hub internal database, artifact, knowledge, or key files",
        );
      }
    }

    if (!allowedDirs.some((dir) => isUnderCanonicalDir(canonical, dir))) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_TOKEN_FILE_PATH",
        "auth.tokenFilePath must reside under an allowed user config or Nous profile secrets directory",
      );
    }

    if (existsSync(canonical)) {
      let st;
      try {
        st = statSync(canonical);
      } catch {
        throw new CliQuotaHttpError(
          400,
          "INVALID_TOKEN_FILE_PATH",
          "Unable to stat auth.tokenFilePath",
        );
      }
      if (!st.isFile()) {
        throw new CliQuotaHttpError(
          400,
          "INVALID_TOKEN_FILE_PATH",
          "auth.tokenFilePath must point to a regular file",
        );
      }
    }
  }

  private loadPersistedCustomProviders(): CustomQuotaProviderConfig[] {
    try {
      const row = this.ctx.coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = ?")
        .get(CUSTOM_PROVIDERS_META_KEY) as { value?: string } | undefined;
      if (!row?.value) return [];
      const rawArr = JSON.parse(row.value) as unknown;
      if (!Array.isArray(rawArr)) return [];
      const valid: CustomQuotaProviderConfig[] = [];
      for (const item of rawArr) {
        const parsed = CustomQuotaProviderConfigSchema.safeParse(item);
        if (parsed.success) {
          valid.push(parsed.data);
        }
      }
      return valid;
    } catch {
      return [];
    }
  }

  private persistCustomProviders(): void {
    this.ctx.coreDb.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)")
      .run(CUSTOM_PROVIDERS_META_KEY, JSON.stringify(this.customProviders));
  }

  public listCustomProviders(): CustomQuotaProviderView[] {
    return this.customProviders.map((cfg) => toCustomQuotaProviderView(cfg));
  }

  public upsertCustomProvider(rawInput: CustomQuotaProviderUpsert): CustomQuotaProviderView {
    const parsedInput = CustomQuotaProviderUpsertSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_CUSTOM_PROVIDER",
        parsedInput.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }

    const input = parsedInput.data;
    const existingIdx = this.customProviders.findIndex((c) => c.id === input.id);
    const existing = existingIdx >= 0 ? this.customProviders[existingIdx] : undefined;

    if (!existing && this.customProviders.length >= MAX_CUSTOM_QUOTA_PROVIDERS) {
      throw new CliQuotaHttpError(
        400,
        "CUSTOM_PROVIDER_LIMIT_EXCEEDED",
        `At most ${MAX_CUSTOM_QUOTA_PROVIDERS} custom quota providers are allowed.`,
      );
    }

    let mergedCandidate: unknown = input;
    if (input.kind === "http_json") {
      const prevHttp = existing?.kind === "http_json" ? existing : undefined;
      let mergedHeaders: Record<string, string> | undefined = input.headers
        ? { ...input.headers }
        : undefined;
      if (mergedHeaders && prevHttp?.headers) {
        for (const [k, v] of Object.entries(mergedHeaders)) {
          if (v === "[REDACTED]" && prevHttp.headers[k] !== undefined) {
            mergedHeaders[k] = prevHttp.headers[k]!;
          }
        }
      }
      let mergedAuth: Record<string, unknown> | undefined;
      if (input.auth) {
        if (input.auth.type === "none") {
          mergedAuth = { type: "none" };
        } else {
          const tokenFilePath =
            input.auth.tokenFilePath && input.auth.tokenFilePath.trim().length > 0
              ? input.auth.tokenFilePath.trim()
              : prevHttp?.auth?.tokenFilePath;
          mergedAuth = {
            type: input.auth.type,
            ...(input.auth.type === "header_file" && input.auth.headerName
              ? { headerName: input.auth.headerName }
              : {}),
            ...(tokenFilePath ? { tokenFilePath } : {}),
          };
        }
      }

      mergedCandidate = {
        ...input,
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        ...(mergedAuth ? { auth: mergedAuth } : {}),
      };
    }

    const validated = CustomQuotaProviderConfigSchema.safeParse(mergedCandidate);
    if (!validated.success) {
      throw new CliQuotaHttpError(
        400,
        "INVALID_CUSTOM_PROVIDER",
        validated.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }

    const saved = validated.data;
    this.validateCustomProviderSecurity(saved);
    if (existingIdx >= 0) {
      this.customProviders[existingIdx] = saved;
    } else {
      this.customProviders.push(saved);
    }
    this.persistCustomProviders();

    // Clear cached readings for this provider ID across nodes/hub so updated config takes effect cleanly
    this.clearCachedReadingsForProvider(saved.id);
    return toCustomQuotaProviderView(saved);
  }

  public deleteCustomProvider(id: string): { ok: true; id: string; deleted: true } {
    const normalizedId = id.trim().toLowerCase();
    const idx = this.customProviders.findIndex((c) => c.id === normalizedId);
    if (idx < 0) {
      throw new CliQuotaHttpError(
        404,
        "CUSTOM_PROVIDER_NOT_FOUND",
        `Unknown custom quota provider: ${id}`,
      );
    }
    this.customProviders.splice(idx, 1);
    this.persistCustomProviders();
    this.clearCachedReadingsForProvider(normalizedId);
    return { ok: true, id: normalizedId, deleted: true };
  }

  private clearCachedReadingsForProvider(providerId: string): void {
    const normalized = normalizeQuotaProviderId(providerId);
    const suffix = `::${normalized}`;
    for (const key of [...this.quotaCache.keys()]) {
      if (key.endsWith(suffix)) {
        this.quotaCache.delete(key);
      }
    }
    try {
      deleteProviderQuotaSnapshotsByProvider(this.ctx.coreDb.db, normalized);
    } catch {
      // Best-effort DB cleanup
    }
  }

  private buildHubCustomQuotaProbeOptions() {
    const allowedTokenFileRoots = [...buildDefaultAllowedTokenDirs(), ...this.extraAllowedTokenDirs];
    return {
      nodeId: HUB_QUOTA_NODE_ID,
      fetchImpl: this.fetchImpl,
      now: this.now,
      networkBoundary: this.ctx.networkBoundary,
      ...(allowedTokenFileRoots.length > 0 ? { allowedTokenFileRoots } : {}),
    };
  }

  public async testCustomProvider(
    id: string,
  ): Promise<{ ok: boolean; reading: ProviderQuotaReading }> {
    const normalizedId = id.trim().toLowerCase();
    const cfg = this.customProviders.find((c) => c.id === normalizedId);
    if (!cfg) {
      throw new CliQuotaHttpError(
        404,
        "CUSTOM_PROVIDER_NOT_FOUND",
        `Unknown custom quota provider: ${id}`,
      );
    }

    if (cfg.scope === "hub") {
      this.validateCustomProviderSecurity(cfg);
      const rawReading = await probeCustomQuotaProvider(
        cfg,
        this.buildHubCustomQuotaProbeOptions(),
      );
      const sanitized: ProviderQuotaReading = {
        ...rawReading,
        nodeId: HUB_QUOTA_NODE_ID,
        nodeName: "Hub",
        scope: "hub",
        lastError: rawReading.lastError ? redactSecrets(rawReading.lastError).slice(0, 512) : null,
      };
      if (cfg.enabled) {
        this.mergeQuotaReadingIntoCache(HUB_QUOTA_NODE_STUB, sanitized);
      }
      return { ok: sanitized.status === "ok", reading: sanitized };
    }

    const nodeId = cfg.nodeId!;
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (!node) {
      throw new CliQuotaHttpError(404, "NODE_NOT_FOUND", `Unknown node: ${nodeId}`);
    }
    if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
      throw new CliQuotaHttpError(503, "NODE_OFFLINE", `Node "${nodeId}" is offline`);
    }

    try {
      const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
        nodeId,
        "node.provider_quota",
        {
          provider: cfg.id,
          force: true,
          allowManualClaudeOAuth: false,
          customProviders: [cfg],
          networkBoundary: this.ctx.networkBoundary,
        },
        { priority: "control", timeoutMs: Math.min(65_000, cfg.timeoutMs + 10_000) },
      );
      const report = NodeProviderQuotaReportSchema.parse(raw);
      const found = report.readings.find((r) => normalizeQuotaProviderId(r.provider) === cfg.id);
      const reading: ProviderQuotaReading = found
        ? {
            ...found,
            nodeId: node.id,
            nodeName: node.name,
            scope: "node",
            lastError: found.lastError ? redactSecrets(found.lastError).slice(0, 512) : null,
          }
        : {
            nodeId: node.id,
            nodeName: node.name,
            scope: "node",
            provider: cfg.id,
            displayName: cfg.displayName,
            status: "unsupported_by_node",
            source: cfg.kind === "http_json" ? "custom_api" : "custom_command",
            planType: null,
            reason: "unsupported_by_node",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: this.now(),
            stale: false,
            lastError: "Node agent did not return a reading for this custom quota provider; upgrade the node agent.",
          };
      if (cfg.enabled && found) {
        this.mergeQuotaReadingIntoCache(node, reading);
      }
      return { ok: reading.status === "ok", reading };
    } catch (err) {
      if (err instanceof NodeNotConnectedError) {
        throw new CliQuotaHttpError(503, "NODE_OFFLINE", `Node "${nodeId}" is offline`);
      }
      if (isUnsupportedRpcError(err)) {
        const reading: ProviderQuotaReading = {
          nodeId: node.id,
          nodeName: node.name,
          scope: "node",
          provider: cfg.id,
          displayName: cfg.displayName,
          status: "unsupported_by_node",
          source: cfg.kind === "http_json" ? "custom_api" : "custom_command",
          planType: null,
          reason: "unsupported_by_node",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt: this.now(),
          stale: false,
          lastError: "Node agent predates provider quota support; upgrade the node agent.",
        };
        return { ok: false, reading };
      }
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
      const reading: ProviderQuotaReading = {
        nodeId: node.id,
        nodeName: node.name,
        scope: "node",
        provider: cfg.id,
        displayName: cfg.displayName,
        status: "error",
        source: cfg.kind === "http_json" ? "custom_api" : "custom_command",
        planType: null,
        reason: "rpc_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt: this.now(),
        stale: false,
        lastError: safeErr,
      };
      return { ok: false, reading };
    }
  }

  private loadPersistedPolicy(seed?: Partial<ProviderQuotaPolicy>): ProviderQuotaPolicy {
    try {
      const row = this.ctx.coreDb.db
        .prepare("SELECT value FROM schema_meta WHERE key = ?")
        .get(POLICY_META_KEY) as { value?: string } | undefined;
      if (row?.value) {
        return ProviderQuotaPolicySchema.parse(JSON.parse(row.value));
      }
    } catch {
      // ignore corrupted meta and fall back to safe default
    }
    return ProviderQuotaPolicySchema.parse({
      claudeOAuthManualCheckEnabled: false,
      ...(seed ?? {}),
    });
  }

  public getPolicy(): ProviderQuotaPolicy {
    return { ...this.policy };
  }

  public updatePolicy(patch: { claudeOAuthManualCheckEnabled: boolean }): ProviderQuotaPolicy {
    const next = ProviderQuotaPolicySchema.parse({
      ...this.policy,
      claudeOAuthManualCheckEnabled: patch.claudeOAuthManualCheckEnabled,
    });
    this.policy = next;
    this.ctx.coreDb.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)")
      .run(POLICY_META_KEY, JSON.stringify(next));
    return { ...next };
  }

  public startBackgroundRefresh(): void {
    // Non-blocking startup prewarm for any already-online nodes / hub custom providers
    this.prewarmOnlineNodes();
    if (this.backgroundTimer || this.backgroundIntervalMs <= 0) return;
    this.backgroundTimer = setInterval(() => {
      // Only gently refresh safe native CLI adapters (antigravity, codex) while UI clients are subscribed.
      // NEVER background-poll Claude OAuth!
      const subscribedClients =
        this.ctx.uiSockets.clients.size + this.ctx.uiSockets.virtualClientCount;
      if (subscribedClients <= 0) return;
      void this.refreshSafeNativeQuotaForAllOnlineNodes({ force: false })
        .then(() => {
          const onlineIds = this.ctx.orchestrator
            .listNodes()
            .filter((n) => this.ctx.nodeBridge.isNodeConnected(n.id))
            .map((n) => n.id);
          if (onlineIds.length > 0) {
            this.broadcastQuotaUpdated(onlineIds);
          }
        })
        .catch(() => undefined);
    }, this.backgroundIntervalMs);
    this.backgroundTimer.unref();
  }

  /**
   * Triggers a non-blocking async prewarm for all currently online nodes (and enabled Hub-scoped
   * custom providers) so subsequent popover opens serve warm snapshots in <50ms.
   */
  public prewarmOnlineNodes(): void {
    const onlineNodes = this.ctx.orchestrator
      .listNodes()
      .filter(
        (n) =>
          this.ctx.nodeBridge.isNodeConnected(n.id) && n.capabilities?.providerQuota === true,
      );
    const hasHubCustoms = this.customProviders.some((c) => c.enabled && c.scope === "hub");
    if (onlineNodes.length === 0 && !hasHubCustoms) return;
    void Promise.all([
      hasHubCustoms ? this.refreshHubCustomProviders({ force: false }) : Promise.resolve(),
      onlineNodes.length > 0
        ? this.refreshSafeNativeQuotaForNodes(onlineNodes, {
            force: false,
            deduplicateAcrossNodes: true,
          })
        : Promise.resolve(),
    ])
      .then(() => {
        const ids = onlineNodes.map((n) => n.id);
        if (hasHubCustoms) ids.push(HUB_QUOTA_NODE_ID);
        if (ids.length > 0) this.broadcastQuotaUpdated(ids);
      })
      .catch(() => undefined);
  }

  /**
   * Triggers a non-blocking async prewarm when a node registers or reconnects.
   * Only dispatches to nodes advertising `capabilities.providerQuota === true` so legacy,
   * minimal, or insecure-transport nodes never receive unsolicited `node.provider_quota` RPCs.
   * Respects freshness TTL and cross-node same-account deduplication (zero Claude OAuth calls).
   */
  public prewarmNode(nodeId: string): void {
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (!node || !this.ctx.nodeBridge.isNodeConnected(nodeId)) return;
    if (node.capabilities?.providerQuota !== true) return;

    const now = this.now();
    // If this node already shares a known fingerprint with another online node that holds a
    // fresh reading, fan out that fresh reading immediately without spawning a redundant probe.
    for (const builtinProv of ["antigravity", "codex"] as const) {
      const existing = this.quotaCache.get(this.quotaKey(node.id, builtinProv));
      const existingFp = existing?.latest.accountFingerprint;
      if (!existingFp) continue;
      if (now - existing.latest.fetchedAt < this.policy.freshnessTtlMs) continue;
      const freshSibling = this.findFreshOnlineSiblingReading(node.id, builtinProv, existingFp, now);
      if (freshSibling) {
        this.mergeQuotaReadingIntoCache(node, {
          ...freshSibling,
          nodeId: node.id,
          nodeName: node.name,
          accountFingerprint: existingFp,
        });
      }
    }

    void this.refreshSafeNativeQuotaForNode(node, { force: false })
      .then(() => {
        this.broadcastQuotaUpdated([node.id]);
      })
      .catch(() => undefined);
  }

  private findFreshOnlineSiblingReading(
    excludeNodeId: string,
    provider: string,
    accountFingerprint: string,
    now: number,
  ): ProviderQuotaReading | null {
    for (const other of this.ctx.orchestrator.listNodes()) {
      if (other.id === excludeNodeId) continue;
      if (!this.ctx.nodeBridge.isNodeConnected(other.id)) continue;
      const rec = this.quotaCache.get(this.quotaKey(other.id, provider));
      if (
        rec &&
        rec.latest.status === "ok" &&
        rec.latest.accountFingerprint === accountFingerprint &&
        now - rec.latest.fetchedAt < this.policy.freshnessTtlMs
      ) {
        return rec.latest;
      }
    }
    return null;
  }

  public stopBackgroundRefresh(): void {
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
  }

  // --------------------------------------------------------------------------
  // Part 1: Public Release Metadata Cache & Fleet CLI Versions
  // --------------------------------------------------------------------------

  private async lookupLatestRelease(
    url: string,
    parser: "agy_manifest" | "brew_cask" | "npm_latest" | "claude_latest" | "github_codex",
    bypassCache: boolean,
  ): Promise<ReleaseLookupResult> {
    const now = this.now();
    if (!bypassCache) {
      const cached = this.releaseCache.get(url);
      if (cached && now - cached.fetchedAt < RELEASE_CACHE_TTL_MS) {
        return cached;
      }
    }

    const existing = this.releaseInFlight.get(url);
    if (existing) {
      return existing;
    }

    const promise = (async (): Promise<ReleaseLookupResult> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), RELEASE_FETCH_TIMEOUT_MS);
      try {
        const resp = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            Accept: parser === "claude_latest" ? "text/plain, application/json" : "application/json",
            "User-Agent": `nous-hub/${this.ctx.hubVersion}`,
          },
          signal: controller.signal,
        });
        if (!resp.ok) {
          const result: ReleaseLookupResult = {
            version: null,
            error: `HTTP ${resp.status} from release source`,
            fetchedAt: this.now(),
          };
          this.releaseCache.set(url, result);
          return result;
        }

        let version: string | null = null;
        if (parser === "claude_latest") {
          const text = (await resp.text()).trim();
          if (text.startsWith("{")) {
            const data = JSON.parse(text) as Record<string, unknown>;
            version = extractSemver(
              typeof data.version === "string"
                ? data.version
                : typeof data.latest === "string"
                  ? data.latest
                  : null,
            );
          } else {
            version = extractSemver(text);
          }
        } else {
          const data = (await resp.json()) as Record<string, unknown>;
          if (parser === "agy_manifest") {
            const raw =
              typeof data.version === "string"
                ? data.version
                : typeof data.latest === "string"
                  ? data.latest
                  : typeof data.latestVersion === "string"
                    ? data.latestVersion
                    : null;
            version = extractSemver(raw);
          } else if (parser === "brew_cask") {
            const raw = typeof data.version === "string" ? data.version : null;
            version = extractSemver(raw);
          } else if (parser === "npm_latest") {
            const raw = typeof data.version === "string" ? data.version : null;
            version = extractSemver(raw);
          } else if (parser === "github_codex") {
            const raw =
              typeof data.tag_name === "string"
                ? data.tag_name
                : typeof data.name === "string"
                  ? data.name
                  : null;
            version = extractSemver(raw);
          }
        }

        const result: ReleaseLookupResult = {
          version,
          error: version ? null : "Could not parse version from release metadata",
          fetchedAt: this.now(),
        };
        this.releaseCache.set(url, result);
        return result;
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        const result: ReleaseLookupResult = {
          version: null,
          error: msg.slice(0, 256),
          fetchedAt: this.now(),
        };
        // Short negative cache (or reuse stale valid if present)
        const prev = this.releaseCache.get(url);
        if (prev?.version) {
          return { version: prev.version, error: result.error, fetchedAt: prev.fetchedAt };
        }
        return result;
      } finally {
        clearTimeout(timer);
        this.releaseInFlight.delete(url);
      }
    })();

    this.releaseInFlight.set(url, promise);
    return promise;
  }

  private async enrichNodeCliReport(
    report: NodeCliVersionsReport,
    bypassReleaseCache: boolean,
  ): Promise<NodeCliVersionsReport> {
    let outdatedCount = 0;
    const enrichedEntries = await Promise.all(
      report.entries.map(async (entry): Promise<CliVersionEntry> => {
        if (!entry.installed) {
          return { ...entry, status: "not_installed" };
        }
        const spec = resolveLatestReleaseLookupSpec(entry, report.platform, report.arch, report.libc);
        if (!spec) {
          return entry;
        }
        const lookup = await this.lookupLatestRelease(spec.url, spec.parser, bypassReleaseCache);
        let status = entry.status;
        if (entry.installedVersion && lookup.version) {
          const cmp = compareSemverSafe(entry.installedVersion, lookup.version);
          if (cmp !== null) {
            status = cmp < 0 ? "outdated" : "up_to_date";
          } else {
            status = "unknown";
          }
        } else if (entry.probeError && !entry.installedVersion) {
          status = "error";
        } else {
          status = "unknown";
        }
        if (status === "outdated") {
          outdatedCount += 1;
        }
        return {
          ...entry,
          latestVersion: lookup.version,
          lookupError: lookup.error,
          status,
        };
      }),
    );

    return {
      ...report,
      entries: enrichedEntries,
      outdatedCount,
    };
  }

  private async probeSingleNodeCliVersions(
    node: NodeRecord,
    opts: { force: boolean; bypassReleaseCache: boolean },
  ): Promise<NodeCliVersionsReport> {
    const checkedAt = this.now();
    if (!this.ctx.nodeBridge.isNodeConnected(node.id)) {
      return {
        nodeId: node.id,
        nodeName: node.name,
        platform: node.platform,
        arch: node.arch,
        status: "offline",
        checkedAt,
        cached: false,
        entries: [],
        outdatedCount: 0,
        error: null,
      };
    }

    try {
      const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
        node.id,
        "node.cli_versions",
        { force: opts.force },
        { priority: "control", timeoutMs: 25_000 },
      );
      const parsed = NodeCliVersionsReportSchema.parse(raw);
      const enriched = await this.enrichNodeCliReport(
        {
          ...parsed,
          nodeId: node.id,
          nodeName: node.name,
        },
        opts.bypassReleaseCache,
      );
      this.nodeCliVersionsCache.set(node.id, enriched);
      return enriched;
    } catch (err) {
      if (err instanceof NodeNotConnectedError) {
        return {
          nodeId: node.id,
          nodeName: node.name,
          platform: node.platform,
          arch: node.arch,
          status: "offline",
          checkedAt,
          cached: false,
          entries: [],
          outdatedCount: 0,
          error: null,
        };
      }
      if (isUnsupportedRpcError(err)) {
        return {
          nodeId: node.id,
          nodeName: node.name,
          platform: node.platform,
          arch: node.arch,
          status: "unsupported_by_node",
          checkedAt,
          cached: false,
          entries: [],
          outdatedCount: 0,
          error: "Node agent predates CLI version audit support; upgrade the node agent.",
        };
      }
      return {
        nodeId: node.id,
        nodeName: node.name,
        platform: node.platform,
        arch: node.arch,
        status: "error",
        checkedAt,
        cached: false,
        entries: [],
        outdatedCount: 0,
        error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
  }

  public async getFleetCliVersions(opts: {
    refresh?: boolean;
    nodeId?: string;
  } = {}): Promise<FleetCliVersionsResponse> {
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes = opts.nodeId
      ? allNodes.filter((n) => n.id === opts.nodeId)
      : allNodes;

    const reports = await Promise.all(
      targetNodes.map((node) =>
        this.probeSingleNodeCliVersions(node, {
          force: Boolean(opts.refresh),
          bypassReleaseCache: Boolean(opts.refresh),
        }),
      ),
    );

    const totalOutdated = reports.reduce((acc, r) => acc + r.outdatedCount, 0);
    return {
      generatedAt: this.now(),
      totalOutdated,
      nodes: reports,
    };
  }

  public async checkNodeCliVersions(
    nodeId: string,
    opts: { force?: boolean } = {},
  ): Promise<NodeCliVersionsReport> {
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (!node) {
      throw new CliQuotaHttpError(404, "NODE_NOT_FOUND", `Unknown node: ${nodeId}`);
    }
    if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
      throw new CliQuotaHttpError(503, "NODE_OFFLINE", `Node "${nodeId}" is offline`);
    }
    return this.probeSingleNodeCliVersions(node, {
      force: Boolean(opts.force),
      bypassReleaseCache: Boolean(opts.force),
    });
  }

  public async updateNodeCli(
    nodeId: string,
    opts: { cli: string; forceIfBusy?: boolean },
  ): Promise<CliUpdateResult> {
    const node = this.ctx.orchestrator.getNode(nodeId);
    if (!node) {
      throw new CliQuotaHttpError(404, "NODE_NOT_FOUND", `Unknown node: ${nodeId}`);
    }
    if (!this.ctx.nodeBridge.isNodeConnected(nodeId)) {
      throw new CliQuotaHttpError(503, "NODE_OFFLINE", `Node "${nodeId}" is offline`);
    }

    const cliKey = opts.cli.trim().toLowerCase();
    const lockKey = `${nodeId}::${cliKey}`;
    if (this.cliUpdateInFlight.has(lockKey)) {
      throw new CliQuotaHttpError(
        409,
        "CLI_UPDATE_IN_PROGRESS",
        `CLI update for "${cliKey}" is already running on node "${nodeId}"`,
      );
    }

    // Hub-side busy-session guard before invoking remote update
    if (!opts.forceIfBusy) {
      const targetProviders = matchingSessionProvidersForCli(cliKey);
      const sessions = this.ctx.orchestrator.listSessions({ archived: false });
      const busySession = sessions.find(
        (s) =>
          s.nodeId === nodeId &&
          (s.status === "running" ||
            s.status === "awaiting_approval" ||
            s.status === "checkpointing") &&
          targetProviders.has(s.provider.trim().toLowerCase()),
      );
      if (busySession) {
        throw new CliQuotaHttpError(
          409,
          "PROVIDER_BUSY",
          `Cannot update "${cliKey}" on node "${nodeId}" while active session "${busySession.id}" (${busySession.provider}) is running. Wait for it to finish or pass forceIfBusy=true.`,
        );
      }
    }

    this.cliUpdateInFlight.add(lockKey);
    const prevCachedEntry = this.nodeCliVersionsCache
      .get(nodeId)
      ?.entries.find((e) => e.id === cliKey);
    try {
      const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
        nodeId,
        "node.cli_update",
        { cli: cliKey, forceIfBusy: Boolean(opts.forceIfBusy) },
        { priority: "control", timeoutMs: 190_000 },
      );
      const parsed = CliUpdateResultSchema.parse(raw);

      // Invalidate & refresh Hub's cached node CLI snapshot immediately so subsequent
      // GET /api/v1/fleet/cli-versions reflects the real post-update state.
      this.nodeCliVersionsCache.delete(nodeId);
      const postReport = await this.probeSingleNodeCliVersions(node, {
        force: true,
        bypassReleaseCache: false,
      });
      const postEntry =
        postReport.status === "ok"
          ? postReport.entries.find((e) => e.id === cliKey)
          : undefined;

      const effectiveNewVersion = parsed.newVersion ?? postEntry?.installedVersion ?? null;
      const knownLatest = postEntry?.latestVersion ?? prevCachedEntry?.latestVersion ?? null;
      const knownPath =
        postEntry?.binaryPath ??
        postEntry?.realPath ??
        prevCachedEntry?.binaryPath ??
        prevCachedEntry?.realPath ??
        null;

      const versionUnchanged =
        Boolean(parsed.previousVersion && effectiveNewVersion) &&
        (compareSemverSafe(parsed.previousVersion, effectiveNewVersion) === 0 ||
          parsed.previousVersion!.trim() === effectiveNewVersion!.trim());
      const stillStrictlyOutdated =
        Boolean(effectiveNewVersion && knownLatest) &&
        (compareSemverSafe(effectiveNewVersion, knownLatest) ?? 0) < 0;

      if (parsed.ok && versionUnchanged && stillStrictlyOutdated) {
        const pathPart = knownPath ? ` at ${knownPath}` : "";
        return {
          ...parsed,
          nodeId,
          newVersion: effectiveNewVersion,
          ok: false,
          verified: false,
          stdout: redactSecrets(parsed.stdout),
          stderr: redactSecrets(parsed.stderr),
          error: `Update command succeeded, but probed binary${pathPart} is still v${effectiveNewVersion} (expected v${knownLatest}).`,
        };
      }

      return {
        ...parsed,
        nodeId,
        newVersion: effectiveNewVersion,
        stdout: redactSecrets(parsed.stdout),
        stderr: redactSecrets(parsed.stderr),
        error: parsed.error ? redactSecrets(parsed.error) : null,
      };
    } catch (err) {
      if (err instanceof CliQuotaHttpError) throw err;
      if (err instanceof NodeNotConnectedError) {
        throw new CliQuotaHttpError(503, "NODE_OFFLINE", redactSecrets(err.message));
      }
      if (isUnsupportedRpcError(err)) {
        throw new CliQuotaHttpError(
          501,
          "UNSUPPORTED_BY_NODE",
          `Node "${nodeId}" does not support remote CLI updates (upgrade node agent first).`,
        );
      }
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      if (/\bPROVIDER_BUSY\b/.test(msg)) {
        throw new CliQuotaHttpError(409, "PROVIDER_BUSY", msg);
      }
      if (/\bCLI_UPDATE_IN_PROGRESS\b/.test(msg)) {
        throw new CliQuotaHttpError(409, "CLI_UPDATE_IN_PROGRESS", msg);
      }
      throw new CliQuotaHttpError(502, "CLI_UPDATE_FAILED", msg);
    } finally {
      this.cliUpdateInFlight.delete(lockKey);
    }
  }

  // --------------------------------------------------------------------------
  // Part 2: Account-Safe Provider Plan Quota Monitor
  // --------------------------------------------------------------------------

  private quotaKey(nodeId: string, provider: string): string {
    return `${nodeId}::${normalizeQuotaProviderId(provider)}`;
  }

  /**
   * Feeds passive ACP `quota_status` extension events into the Hub per-(nodeId, provider)
   * quota snapshot store. Zero extra HTTP requests!
   */
  public recordPassiveAcpQuotaEvent(
    nodeId: string,
    rawProvider: string,
    payload: AcpExtensionEventPayload,
  ): void {
    const provider = normalizeQuotaProviderId(rawProvider);
    const now = payload.timestamp || this.now();
    const key = this.quotaKey(nodeId, provider);
    const node = this.ctx.orchestrator.getNode(nodeId);

    const windows: QuotaWindow[] = [];
    const reset = parseResetTimestamp(payload.quotaResetAt);
    let remainingPercent: number | null = null;
    let usedPercent: number | null = null;

    if (
      typeof payload.quotaRemaining === "number" &&
      typeof payload.quotaLimit === "number" &&
      payload.quotaLimit > 0
    ) {
      remainingPercent = clampPct((payload.quotaRemaining / payload.quotaLimit) * 100);
      usedPercent = clampPct(100 - remainingPercent);
    } else if (typeof payload.quotaRemaining === "number" && payload.quotaRemaining <= 100) {
      remainingPercent = clampPct(payload.quotaRemaining);
      usedPercent = clampPct(100 - remainingPercent);
    } else if (payload.quotaExhausted) {
      remainingPercent = 0;
      usedPercent = 100;
    }

    windows.push({
      id: "passive_session_quota",
      label: payload.summary ? redactSecrets(payload.summary).slice(0, 80) : "Session Quota",
      remainingPercent,
      usedPercent,
      remainingAmount: payload.quotaRemaining ?? null,
      limitAmount: payload.quotaLimit ?? null,
      resetsAt: reset.iso,
      resetsAtMs: reset.ms,
      exhausted: Boolean(payload.quotaExhausted),
    });

    const reading: ProviderQuotaReading = {
      nodeId,
      nodeName: node?.name,
      provider,
      displayName: providerDisplayName(provider),
      status: payload.quotaExhausted ? "rate_limited" : "ok",
      source: "passive_session",
      planType: null,
      reason: payload.quotaExhausted ? "quota_exhausted" : null,
      windows,
      buckets: [],
      extraUsage: null,
      fetchedAt: now,
      stale: false,
      staleReason: null,
      lastError: null,
      cooldownUntilMs: payload.quotaExhausted ? reset.ms : null,
    };

    const prev = this.quotaCache.get(key);
    this.quotaCache.set(key, {
      lastValid: reading.status === "ok" ? reading : (prev?.lastValid ?? reading),
      latest: reading,
      consecutive429s: prev?.consecutive429s ?? 0,
      cooldownUntilMs: reading.cooldownUntilMs ?? prev?.cooldownUntilMs ?? null,
      authCircuitOpen: prev?.authCircuitOpen ?? false,
      failedCredentialFingerprint: prev?.failedCredentialFingerprint ?? null,
    });
    if (reading.status === "ok") {
      this.persistQuotaSnapshotSafe(reading);
    }
  }

  private mergeQuotaReadingIntoCache(
    node: Pick<NodeRecord, "id" | "name">,
    incoming: ProviderQuotaReading,
  ): ProviderQuotaReading {
    const now = this.now();
    const provider = normalizeQuotaProviderId(incoming.provider);
    const key = this.quotaKey(node.id, provider);
    const prev = this.quotaCache.get(key);

    const baseSanitized: ProviderQuotaReading = {
      ...incoming,
      nodeId: node.id,
      nodeName: node.name,
      provider,
      displayName: incoming.displayName || providerDisplayName(provider),
      lastError: incoming.lastError ? redactSecrets(incoming.lastError).slice(0, 512) : null,
    };
    const effectiveFp = this.resolveEffectiveAccountFingerprint(baseSanitized);
    const sanitized: ProviderQuotaReading = effectiveFp
      ? { ...baseSanitized, accountFingerprint: effectiveFp }
      : baseSanitized;

    if (sanitized.status === "ok") {
      this.quotaCache.set(key, {
        lastValid: sanitized,
        latest: sanitized,
        consecutive429s: 0,
        cooldownUntilMs: null,
        authCircuitOpen: false,
        failedCredentialFingerprint: null,
      });
      this.persistQuotaSnapshotSafe(sanitized);
      return sanitized;
    }

    if (sanitized.status === "rate_limited" || sanitized.httpStatus === 429) {
      const nextCount = (prev?.consecutive429s ?? 0) + 1;
      const baseIdx = Math.min(nextCount - 1, CLAUDE_429_BACKOFF_SCHEDULE_MS.length - 1);
      const baseBackoffMs = CLAUDE_429_BACKOFF_SCHEDULE_MS[baseIdx]!;
      const jitterFactor = 1 + Math.max(0, Math.min(1, this.jitter())) * 0.2;
      const jitteredBackoffMs = Math.round(baseBackoffMs * jitterFactor);
      const retryAfterMs =
        typeof sanitized.retryAfterSeconds === "number" && sanitized.retryAfterSeconds > 0
          ? sanitized.retryAfterSeconds * 1000
          : 0;
      const effectiveBackoffMs = Math.min(
        QUOTA_STALE_RATE_LIMITED_TTL_MS,
        Math.max(jitteredBackoffMs, retryAfterMs),
      );
      const cooldownUntilMs = now + effectiveBackoffMs;
      const nextLatest: ProviderQuotaReading = {
        ...sanitized,
        status: "rate_limited",
        cooldownUntilMs,
      };
      this.quotaCache.set(key, {
        lastValid: prev?.lastValid ?? null,
        latest: nextLatest,
        consecutive429s: nextCount,
        cooldownUntilMs,
        authCircuitOpen: prev?.authCircuitOpen ?? false,
        failedCredentialFingerprint: prev?.failedCredentialFingerprint ?? null,
      });
      return this.materializeReading(this.quotaCache.get(key)!);
    }

    if (
      sanitized.status === "auth_error" ||
      sanitized.httpStatus === 401 ||
      sanitized.httpStatus === 403
    ) {
      const nextLatest: ProviderQuotaReading = {
        ...sanitized,
        status: "auth_error",
        reason: "circuit_open_auth",
      };
      this.quotaCache.set(key, {
        lastValid: prev?.lastValid ?? null,
        latest: nextLatest,
        consecutive429s: prev?.consecutive429s ?? 0,
        cooldownUntilMs: prev?.cooldownUntilMs ?? null,
        authCircuitOpen: true,
        failedCredentialFingerprint:
          sanitized.credentialFingerprint ?? prev?.failedCredentialFingerprint ?? "unknown",
      });
      return this.materializeReading(this.quotaCache.get(key)!);
    }

    // Transient error / unavailable: keep lastValid for stale-while-error window if applicable
    this.quotaCache.set(key, {
      lastValid: prev?.lastValid ?? null,
      latest: sanitized,
      consecutive429s: prev?.consecutive429s ?? 0,
      cooldownUntilMs: prev?.cooldownUntilMs ?? null,
      authCircuitOpen: prev?.authCircuitOpen ?? false,
      failedCredentialFingerprint: prev?.failedCredentialFingerprint ?? null,
    });
    if (!prev?.lastValid && sanitized.status === "unavailable") {
      this.persistQuotaSnapshotSafe(sanitized);
    }
    return this.materializeReading(this.quotaCache.get(key)!);
  }

  private materializeReading(record: QuotaCacheRecord): ProviderQuotaReading {
    const now = this.now();
    const latest = record.latest;
    const isRateLimited = latest.status === "rate_limited";
    const isTransientError = latest.status === "error" || latest.status === "offline";

    if (record.lastValid && (isRateLimited || isTransientError)) {
      const maxStaleMs = isRateLimited ? QUOTA_STALE_RATE_LIMITED_TTL_MS : QUOTA_STALE_VALID_TTL_MS;
      if (now - record.lastValid.fetchedAt <= maxStaleMs) {
        return {
          ...record.lastValid,
          stale: true,
          staleReason: isRateLimited ? "rate_limited" : latest.reason ?? "refresh_error",
          lastError: latest.lastError ?? null,
          cooldownUntilMs: record.cooldownUntilMs,
        };
      }
    }

    const isStaleByTtl =
      latest.source !== "passive_session" &&
      (latest.status === "ok" || latest.status === "unavailable") &&
      now - latest.fetchedAt >= this.policy.freshnessTtlMs;

    return {
      ...latest,
      ...(isStaleByTtl
        ? {
            stale: true,
            staleReason: latest.staleReason ?? "stale_cache",
          }
        : {}),
      cooldownUntilMs: record.cooldownUntilMs ?? latest.cooldownUntilMs ?? null,
    };
  }

  private async refreshHubCustomProviders(opts: {
    provider?: string;
    force: boolean;
  }): Promise<void> {
    const targetProv = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    const hubCustoms = this.customProviders.filter(
      (c) => c.enabled && c.scope === "hub" && (!targetProv || c.id === targetProv),
    );
    if (hubCustoms.length === 0) return;

    const now = this.now();
    await Promise.all(
      hubCustoms.map(async (cfg) => {
        const key = this.quotaKey(HUB_QUOTA_NODE_ID, cfg.id);
        const existing = this.quotaCache.get(key);
        if (!opts.force && existing && now - existing.latest.fetchedAt < this.policy.freshnessTtlMs) {
          return;
        }
        if (existing?.cooldownUntilMs && now < existing.cooldownUntilMs && !opts.force) {
          return;
        }
        const flightKey = `${HUB_QUOTA_NODE_ID}::${cfg.id}`;
        const inflight = this.quotaInFlight.get(flightKey);
        if (inflight) {
          await inflight;
          return;
        }
        const task = (async () => {
          try {
            this.validateCustomProviderSecurity(cfg);
            const rawReading = await probeCustomQuotaProvider(
              cfg,
              this.buildHubCustomQuotaProbeOptions(),
            );
            this.mergeQuotaReadingIntoCache(HUB_QUOTA_NODE_STUB, {
              ...rawReading,
              nodeId: HUB_QUOTA_NODE_ID,
              nodeName: "Hub",
              scope: "hub",
            });
          } catch (err) {
            const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
            this.mergeQuotaReadingIntoCache(HUB_QUOTA_NODE_STUB, {
              nodeId: HUB_QUOTA_NODE_ID,
              nodeName: "Hub",
              scope: "hub",
              provider: cfg.id,
              displayName: cfg.displayName,
              status: "error",
              source: cfg.kind === "http_json" ? "custom_api" : "custom_command",
              planType: null,
              reason: "probe_error",
              windows: [],
              buckets: [],
              extraUsage: null,
              fetchedAt: this.now(),
              stale: false,
              lastError: safeMsg,
            });
          } finally {
            this.quotaInFlight.delete(flightKey);
          }
        })();
        this.quotaInFlight.set(flightKey, task);
        await task;
      }),
    );
  }

  private async refreshSafeNativeQuotaForNode(
    node: NodeRecord,
    opts: { provider?: string; force: boolean },
  ): Promise<void> {
    const targetProv = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    if (targetProv === "claude") return; // Never called via safe native path

    const nodeCustoms = this.customProviders.filter(
      (c) => c.enabled && c.scope === "node" && c.nodeId === node.id,
    );
    const matchingCustoms = targetProv
      ? nodeCustoms.filter((c) => c.id === targetProv)
      : nodeCustoms;
    const isBuiltInTarget = targetProv === "antigravity" || targetProv === "codex";
    if (targetProv && !isBuiltInTarget && matchingCustoms.length === 0) {
      return;
    }

    const now = this.now();
    if (!this.ctx.nodeBridge.isNodeConnected(node.id)) {
      this.nodeQuotaStatus.set(node.id, {
        nodeId: node.id,
        nodeName: node.name,
        status: "offline",
        error: null,
      });
      return;
    }

    const providersToCheck = targetProv
      ? [targetProv]
      : ["antigravity", "codex", ...matchingCustoms.map((c) => c.id)];
    if (!opts.force) {
      const lastSafeAllAt = this.nodeLastSafeAllProbeAt.get(node.id);
      const safeAllRecentlyProbed =
        lastSafeAllAt !== undefined && now - lastSafeAllAt < this.policy.freshnessTtlMs;
      const allFresh = providersToCheck.every((p) => {
        const rec = this.quotaCache.get(this.quotaKey(node.id, p));
        if (rec !== undefined) {
          return now - rec.latest.fetchedAt < this.policy.freshnessTtlMs;
        }
        return (p === "antigravity" || p === "codex") && safeAllRecentlyProbed;
      });
      if (allFresh) {
        this.nodeQuotaStatus.set(node.id, {
          nodeId: node.id,
          nodeName: node.name,
          status: "ok",
          error: null,
        });
        return;
      }
    }

    const flightKey = `${node.id}::${targetProv ?? "safe_all"}`;
    const inflight = this.quotaInFlight.get(flightKey);
    if (inflight) {
      await inflight;
      return;
    }

    const task = (async () => {
      const probeStartMs = Date.now();
      try {
        const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
          node.id,
          "node.provider_quota",
          {
            ...(targetProv ? { provider: targetProv } : {}),
            force: opts.force,
            allowManualClaudeOAuth: false,
            ...(matchingCustoms.length > 0
              ? { customProviders: matchingCustoms, networkBoundary: this.ctx.networkBoundary }
              : {}),
          },
          { priority: "control", timeoutMs: 30_000 },
        );
        const elapsedMs = Math.max(0, Date.now() - probeStartMs);
        const prevLatency = this.nodeProbeLatencyMs.get(node.id);
        this.nodeProbeLatencyMs.set(
          node.id,
          prevLatency === undefined ? elapsedMs : Math.round(prevLatency * 0.5 + elapsedMs * 0.5),
        );
        const report = NodeProviderQuotaReportSchema.parse(raw);
        for (const reading of report.readings) {
          this.mergeQuotaReadingIntoCache(node, reading);
        }
        if (!targetProv) {
          this.nodeLastSafeAllProbeAt.set(node.id, this.now());
        }
        this.nodeQuotaStatus.set(node.id, {
          nodeId: node.id,
          nodeName: node.name,
          status: "ok",
          error: null,
        });
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          this.nodeQuotaStatus.set(node.id, {
            nodeId: node.id,
            nodeName: node.name,
            status: "offline",
            error: null,
          });
          return;
        }
        if (isUnsupportedRpcError(err)) {
          this.nodeQuotaStatus.set(node.id, {
            nodeId: node.id,
            nodeName: node.name,
            status: "unsupported_by_node",
            error: "Node agent predates provider quota support; upgrade the node agent.",
          });
          return;
        }
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
        this.nodeQuotaStatus.set(node.id, {
          nodeId: node.id,
          nodeName: node.name,
          status: "error",
          error: safeMsg,
        });
        const customById = new Map(matchingCustoms.map((c) => [c.id, c]));
        for (const p of providersToCheck) {
          const customCfg = customById.get(p);
          this.mergeQuotaReadingIntoCache(node, {
            nodeId: node.id,
            nodeName: node.name,
            ...(customCfg ? { scope: "node" as const } : {}),
            provider: p,
            displayName: customCfg?.displayName ?? providerDisplayName(p),
            status: "error",
            source: customCfg
              ? customCfg.kind === "http_json"
                ? "custom_api"
                : "custom_command"
              : p === "codex"
                ? "official_rpc"
                : "official_cli",
            planType: null,
            reason: "rpc_error",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: this.now(),
            stale: false,
            lastError: safeMsg,
          });
        }
      } finally {
        this.quotaInFlight.delete(flightKey);
      }
    })();

    this.quotaInFlight.set(flightKey, task);
    await task;
  }

  private async refreshClaudeManualOAuthForNode(node: NodeRecord): Promise<void> {
    if (!this.policy.claudeOAuthManualCheckEnabled) {
      throw new CliQuotaHttpError(
        403,
        "CLAUDE_MANUAL_OAUTH_DISABLED",
        "Claude manual OAuth quota checks are disabled by default for account safety. Enable 'Claude Manual OAuth Quota Check' in Settings to use on-demand manual checks.",
      );
    }

    const now = this.now();
    if (!this.ctx.nodeBridge.isNodeConnected(node.id)) {
      this.nodeQuotaStatus.set(node.id, {
        nodeId: node.id,
        nodeName: node.name,
        status: "offline",
        error: null,
      });
      return;
    }

    const key = this.quotaKey(node.id, "claude");
    const existing = this.quotaCache.get(key);

    // 1. Hard 60s minimum success guard (even on force click)
    if (
      existing?.latest.source === "manual_oauth" &&
      existing.latest.status === "ok" &&
      now - existing.latest.fetchedAt < QUOTA_MIN_MANUAL_GUARD_MS
    ) {
      return;
    }

    // 2. Active 429 exponential backoff cooldown guard
    if (existing?.cooldownUntilMs && now < existing.cooldownUntilMs) {
      return;
    }

    // 3. In-flight request coalescing per node
    const flightKey = `${node.id}::claude_manual_oauth`;
    const inflight = this.quotaInFlight.get(flightKey);
    if (inflight) {
      await inflight;
      return;
    }

    const task = (async () => {
      try {
        const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
          node.id,
          "node.provider_quota",
          {
            provider: "claude",
            force: true,
            allowManualClaudeOAuth: true,
            ...(existing?.authCircuitOpen && existing.failedCredentialFingerprint
              ? { skipIfCredentialFingerprintMatches: existing.failedCredentialFingerprint }
              : {}),
          },
          { priority: "control", timeoutMs: 25_000 },
        );
        const report = NodeProviderQuotaReportSchema.parse(raw);
        for (const reading of report.readings) {
          this.mergeQuotaReadingIntoCache(node, reading);
        }
        this.nodeQuotaStatus.set(node.id, {
          nodeId: node.id,
          nodeName: node.name,
          status: "ok",
          error: null,
        });
      } catch (err) {
        if (isUnsupportedRpcError(err)) {
          this.nodeQuotaStatus.set(node.id, {
            nodeId: node.id,
            nodeName: node.name,
            status: "unsupported_by_node",
            error: "Node agent predates provider quota support.",
          });
          return;
        }
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
        this.mergeQuotaReadingIntoCache(node, {
          nodeId: node.id,
          nodeName: node.name,
          provider: "claude",
          displayName: "Claude",
          status: "error",
          source: "manual_oauth",
          planType: null,
          reason: "rpc_error",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt: this.now(),
          stale: false,
          lastError: safeMsg,
        });
      } finally {
        this.quotaInFlight.delete(flightKey);
      }
    })();

    this.quotaInFlight.set(flightKey, task);
    await task;
  }

  private async refreshSafeNativeQuotaForNodes(
    nodes: NodeRecord[],
    opts: { provider?: string; force: boolean; deduplicateAcrossNodes: boolean },
  ): Promise<void> {
    const targetProv = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    if (targetProv === "claude") return;

    const onlineNodes: NodeRecord[] = [];
    for (const node of nodes) {
      if (this.ctx.nodeBridge.isNodeConnected(node.id)) {
        onlineNodes.push(node);
      } else {
        this.nodeQuotaStatus.set(node.id, {
          nodeId: node.id,
          nodeName: node.name,
          status: "offline",
          error: null,
        });
      }
    }

    if (onlineNodes.length === 0) return;

    if (!opts.deduplicateAcrossNodes || onlineNodes.length <= 1) {
      await Promise.all(
        onlineNodes.map((node) =>
          this.refreshSafeNativeQuotaForNode(node, {
            provider: targetProv,
            force: opts.force,
          }),
        ),
      );
      return;
    }

    const now = this.now();
    const builtinProviders = targetProv
      ? (["antigravity", "codex"].includes(targetProv) ? [targetProv] : [])
      : ["antigravity", "codex"];

    // Partition online nodes by (provider, accountFingerprint) so only 1 primary/fastest online
    // node is probed per shared account each refresh cycle, and its reading fans out to siblings.
    const dedupPrimaryPlans = new Map<
      string,
      { provider: string; fp: string; primary: NodeRecord; siblings: NodeRecord[] }
    >();
    const dedupSkipped = new Set<string>();

    for (const prov of builtinProviders) {
      const byFp = new Map<string, NodeRecord[]>();
      for (const node of onlineNodes) {
        const rec = this.quotaCache.get(this.quotaKey(node.id, prov));
        const fp = rec?.latest.accountFingerprint;
        if (!fp) continue;
        const list = byFp.get(fp) ?? [];
        list.push(node);
        byFp.set(fp, list);
      }

      for (const [fp, group] of byFp) {
        if (group.length < 2) continue;
        // Prefer the fastest previously observed online node (tie-break deterministically by nodeId)
        const sorted = [...group].sort((a, b) => {
          const la = this.nodeProbeLatencyMs.get(a.id) ?? Number.POSITIVE_INFINITY;
          const lb = this.nodeProbeLatencyMs.get(b.id) ?? Number.POSITIVE_INFINITY;
          if (la !== lb) return la - lb;
          return a.id.localeCompare(b.id);
        });
        const primary = sorted[0]!;
        const siblings = sorted.slice(1);
        dedupPrimaryPlans.set(`${primary.id}::${prov}`, {
          provider: prov,
          fp,
          primary,
          siblings,
        });
        for (const sib of siblings) {
          dedupSkipped.add(`${sib.id}::${prov}`);
        }
      }
    }

    // Track sibling promises so concurrent readers see `refreshing: true` for deduplicated siblings too.
    const siblingDeferreds = new Map<string, () => void>();
    for (const plan of dedupPrimaryPlans.values()) {
      for (const sib of plan.siblings) {
        const fk = `${sib.id}::${plan.provider}`;
        if (!this.quotaInFlight.has(fk)) {
          let release!: () => void;
          const p = new Promise<void>((resolve) => {
            release = resolve;
          });
          this.quotaInFlight.set(fk, p);
          siblingDeferreds.set(fk, () => {
            this.quotaInFlight.delete(fk);
            release();
          });
        }
      }
    }

    try {
      const nodeTasks = onlineNodes.map(async (node) => {
        const nodeCustoms = this.customProviders.filter(
          (c) =>
            c.enabled &&
            c.scope === "node" &&
            c.nodeId === node.id &&
            (!targetProv || c.id === targetProv),
        );
        const allNodeProviders = targetProv
          ? [targetProv]
          : ["antigravity", "codex", ...nodeCustoms.map((c) => c.id)];

        const nonDedupProviders = allNodeProviders.filter(
          (p) => !dedupSkipped.has(`${node.id}::${p}`),
        );

        const lastSafeAllAt = this.nodeLastSafeAllProbeAt.get(node.id);
        const safeAllRecentlyProbed =
          lastSafeAllAt !== undefined && now - lastSafeAllAt < this.policy.freshnessTtlMs;
        const staleProviders = nonDedupProviders.filter((p) => {
          if (opts.force) return true;
          const rec = this.quotaCache.get(this.quotaKey(node.id, p));
          if (rec !== undefined) {
            return now - rec.latest.fetchedAt >= this.policy.freshnessTtlMs;
          }
          return !((p === "antigravity" || p === "codex") && safeAllRecentlyProbed);
        });

        if (staleProviders.length === 0) return;

        // If every provider on this node needs probing (none deduplicated away), issue 1 combined RPC
        if (!targetProv && nonDedupProviders.length === allNodeProviders.length) {
          await this.refreshSafeNativeQuotaForNode(node, { force: opts.force });
        } else {
          await Promise.all(
            staleProviders.map((p) =>
              this.refreshSafeNativeQuotaForNode(node, {
                provider: p,
                force: opts.force,
              }),
            ),
          );
        }
      });

      await Promise.all(nodeTasks);

      // Fan out primary readings to siblings; fall back to probing a sibling if primary failed or changed account.
      await Promise.all(
        [...dedupPrimaryPlans.values()].map(async (plan) => {
          const primaryRec = this.quotaCache.get(this.quotaKey(plan.primary.id, plan.provider));
          const primaryReading = primaryRec?.latest;
          const primaryOk = primaryReading?.status === "ok";
          const primaryFp = primaryReading?.accountFingerprint ?? null;

          if (primaryOk && (!primaryFp || primaryFp === plan.fp)) {
            const effectiveFp = primaryFp ?? plan.fp;
            for (const sib of plan.siblings) {
              this.mergeQuotaReadingIntoCache(sib, {
                ...primaryReading!,
                nodeId: sib.id,
                nodeName: sib.name,
                accountFingerprint: effectiveFp,
              });
              this.nodeQuotaStatus.set(sib.id, {
                nodeId: sib.id,
                nodeName: sib.name,
                status: "ok",
                error: null,
              });
            }
            return;
          }

          // Primary failed or switched to a different account: probe fallback sibling(s)
          let recoveredReading: ProviderQuotaReading | null = null;
          for (const sib of plan.siblings) {
            if (!this.ctx.nodeBridge.isNodeConnected(sib.id)) continue;
            if (recoveredReading) {
              this.mergeQuotaReadingIntoCache(sib, {
                ...recoveredReading,
                nodeId: sib.id,
                nodeName: sib.name,
                accountFingerprint: recoveredReading.accountFingerprint ?? plan.fp,
              });
              this.nodeQuotaStatus.set(sib.id, {
                nodeId: sib.id,
                nodeName: sib.name,
                status: "ok",
                error: null,
              });
              continue;
            }
            await this.refreshSafeNativeQuotaForNode(sib, {
              provider: plan.provider,
              force: opts.force,
            });
            const sibRec = this.quotaCache.get(this.quotaKey(sib.id, plan.provider));
            if (
              sibRec?.latest.status === "ok" &&
              (!sibRec.latest.accountFingerprint || sibRec.latest.accountFingerprint === plan.fp)
            ) {
              recoveredReading = sibRec.latest;
            }
          }
        }),
      );
    } finally {
      for (const release of siblingDeferreds.values()) {
        release();
      }
    }
  }

  private async refreshSafeNativeQuotaForAllOnlineNodes(opts: { force: boolean }): Promise<void> {
    const onlineNodes = this.ctx.orchestrator
      .listNodes()
      .filter((n) => this.ctx.nodeBridge.isNodeConnected(n.id));
    await Promise.all([
      this.refreshHubCustomProviders({ force: opts.force }),
      this.refreshSafeNativeQuotaForNodes(onlineNodes, {
        force: opts.force,
        deduplicateAcrossNodes: true,
      }),
    ]);
  }

  private hasInFlightQuotaRefreshFor(
    targetNodes: NodeRecord[],
    includeHub: boolean,
    targetProvider?: string,
  ): boolean {
    if (this.quotaInFlight.size === 0) return false;
    const nodeIds = new Set(targetNodes.map((n) => n.id));
    if (includeHub) nodeIds.add(HUB_QUOTA_NODE_ID);
    for (const key of this.quotaInFlight.keys()) {
      const sepIdx = key.indexOf("::");
      if (sepIdx < 0) continue;
      const keyNode = key.slice(0, sepIdx);
      const keyProv = key.slice(sepIdx + 2);
      if (!nodeIds.has(keyNode)) continue;
      if (!targetProvider) return true;
      if (keyProv === "safe_all" || keyProv === targetProvider) return true;
    }
    return false;
  }

  private computeSharedNodeMap(): Map<string, string[]> {
    const fpToNodes = new Map<string, Set<string>>();
    for (const node of this.ctx.orchestrator.listNodes()) {
      for (const prov of ["antigravity", "codex", "claude"] as const) {
        const rec = this.quotaCache.get(this.quotaKey(node.id, prov));
        const fp = rec?.latest.accountFingerprint ?? rec?.lastValid?.accountFingerprint;
        if (!fp) continue;
        const mapKey = `${prov}::${fp}`;
        let set = fpToNodes.get(mapKey);
        if (!set) {
          set = new Set<string>();
          fpToNodes.set(mapKey, set);
        }
        set.add(node.id);
      }
    }
    const out = new Map<string, string[]>();
    for (const [k, set] of fpToNodes) {
      if (set.size >= 2) {
        out.set(k, [...set].sort());
      }
    }
    return out;
  }

  private buildProviderQuotaResponse(filter: {
    nodeId?: string;
    provider?: string;
  }): ProviderQuotaResponse {
    const now = this.now();
    const targetProvider = filter.provider ? normalizeQuotaProviderId(filter.provider) : undefined;
    const allNodes = this.ctx.orchestrator.listNodes();
    const includeHub = !filter.nodeId || filter.nodeId === HUB_QUOTA_NODE_ID;
    const targetNodes =
      filter.nodeId === HUB_QUOTA_NODE_ID
        ? []
        : filter.nodeId
          ? allNodes.filter((n) => n.id === filter.nodeId)
          : allNodes;

    const readings: ProviderQuotaReading[] = [];
    const nodeStatuses: ProviderQuotaNodeStatus[] = [];
    const sharedNodeMap = this.computeSharedNodeMap();

    const attachSharedNodes = (reading: ProviderQuotaReading): ProviderQuotaReading => {
      if (reading.nodeId === HUB_QUOTA_NODE_ID || !reading.accountFingerprint) {
        return reading;
      }
      const group = sharedNodeMap.get(`${reading.provider}::${reading.accountFingerprint}`);
      if (!group) return reading;
      const siblings = group.filter((id) => id !== reading.nodeId);
      if (siblings.length === 0) return reading;
      return {
        ...reading,
        sharedNodeIds: siblings,
      };
    };

    // 1. Hub-scoped enabled custom providers (visible across nodes or when filtering by nodeId="hub")
    if (includeHub) {
      const hubCustoms = this.customProviders.filter(
        (c) => c.enabled && c.scope === "hub" && (!targetProvider || c.id === targetProvider),
      );
      for (const cfg of hubCustoms) {
        const rec = this.quotaCache.get(this.quotaKey(HUB_QUOTA_NODE_ID, cfg.id));
        if (rec) {
          readings.push({
            ...this.materializeReading(rec),
            nodeId: HUB_QUOTA_NODE_ID,
            nodeName: "Hub",
            scope: "hub",
          });
        } else {
          readings.push({
            nodeId: HUB_QUOTA_NODE_ID,
            nodeName: "Hub",
            scope: "hub",
            provider: cfg.id,
            displayName: cfg.displayName,
            status: "unavailable",
            source: cfg.kind === "http_json" ? "custom_api" : "custom_command",
            planType: null,
            reason: "not_yet_probed",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: now,
            stale: false,
            lastError: null,
          });
        }
      }
    }

    // 2. Execution node built-in & node-scoped custom providers
    for (const node of targetNodes) {
      const online = this.ctx.nodeBridge.isNodeConnected(node.id);
      const st = this.nodeQuotaStatus.get(node.id) ?? {
        nodeId: node.id,
        nodeName: node.name,
        status: online ? "ok" : "offline",
        error: null,
      };
      nodeStatuses.push(st);

      const nodeCustoms = this.customProviders.filter(
        (c) => c.enabled && c.scope === "node" && c.nodeId === node.id,
      );
      const customById = new Map(nodeCustoms.map((c) => [c.id, c]));

      const candidateProviders = targetProvider
        ? (["antigravity", "codex", "claude"].includes(targetProvider) || customById.has(targetProvider)
            ? [targetProvider]
            : [])
        : ["antigravity", "codex", "claude", ...nodeCustoms.map((c) => c.id)];

      for (const prov of candidateProviders) {
        const customCfg = customById.get(prov);
        const rec = this.quotaCache.get(this.quotaKey(node.id, prov));
        if (rec) {
          readings.push(
            attachSharedNodes({
              ...this.materializeReading(rec),
              ...(customCfg ? { scope: "node" as const } : {}),
            }),
          );
        } else if (prov === "claude") {
          readings.push({
            nodeId: node.id,
            nodeName: node.name,
            provider: "claude",
            displayName: "Claude",
            status: "passive_waiting",
            source: "passive_session",
            planType: null,
            reason: "passive_waiting",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: now,
            stale: false,
            lastError: null,
          });
        } else if (st.status === "unsupported_by_node") {
          readings.push({
            nodeId: node.id,
            nodeName: node.name,
            ...(customCfg ? { scope: "node" as const } : {}),
            provider: prov,
            displayName: customCfg?.displayName ?? providerDisplayName(prov),
            status: "unsupported_by_node",
            source: customCfg
              ? customCfg.kind === "http_json"
                ? "custom_api"
                : "custom_command"
              : prov === "codex"
                ? "official_rpc"
                : "official_cli",
            planType: null,
            reason: "unsupported_by_node",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: now,
            stale: false,
            lastError: st.error ?? null,
          });
        } else if (!online) {
          readings.push({
            nodeId: node.id,
            nodeName: node.name,
            ...(customCfg ? { scope: "node" as const } : {}),
            provider: prov,
            displayName: customCfg?.displayName ?? providerDisplayName(prov),
            status: "offline",
            source: customCfg
              ? customCfg.kind === "http_json"
                ? "custom_api"
                : "custom_command"
              : prov === "codex"
                ? "official_rpc"
                : "official_cli",
            planType: null,
            reason: "node_offline",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: now,
            stale: false,
            lastError: null,
          });
        }
      }
    }

    const refreshing = this.hasInFlightQuotaRefreshFor(targetNodes, includeHub, targetProvider);
    const stale = readings.some((r) => r.stale);

    return {
      generatedAt: now,
      policy: this.getPolicy(),
      readings,
      nodeStatuses,
      refreshing,
      stale,
    };
  }

  public async getProviderQuota(opts: {
    nodeId?: string;
    provider?: string;
    force?: boolean;
  } = {}): Promise<ProviderQuotaResponse> {
    const targetProvider = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    const includeHub = !opts.nodeId || opts.nodeId === HUB_QUOTA_NODE_ID;
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes =
      opts.nodeId === HUB_QUOTA_NODE_ID
        ? []
        : opts.nodeId
          ? allNodes.filter((n) => n.id === opts.nodeId)
          : allNodes;
    const onlineTargetNodes = targetNodes.filter((n) => this.ctx.nodeBridge.isNodeConnected(n.id));

    // NEVER trigger Claude OAuth on GET!
    if (targetProvider === "claude") {
      return this.buildProviderQuotaResponse(opts);
    }

    const now = this.now();
    const hubCustoms = includeHub
      ? this.customProviders.filter(
          (c) => c.enabled && c.scope === "hub" && (!targetProvider || c.id === targetProvider),
        )
      : [];

    let hasAnyCachedReading = false;
    let hasAnyStaleOrMissingTarget = false;

    for (const cfg of hubCustoms) {
      const rec = this.quotaCache.get(this.quotaKey(HUB_QUOTA_NODE_ID, cfg.id));
      if (rec) {
        hasAnyCachedReading = true;
        const inCooldown = Boolean(rec.cooldownUntilMs && now < rec.cooldownUntilMs);
        if (!inCooldown && now - rec.latest.fetchedAt >= this.policy.freshnessTtlMs) {
          hasAnyStaleOrMissingTarget = true;
        }
      } else {
        hasAnyStaleOrMissingTarget = true;
      }
    }

    for (const node of onlineTargetNodes) {
      const nodeCustoms = this.customProviders.filter(
        (c) =>
          c.enabled &&
          c.scope === "node" &&
          c.nodeId === node.id &&
          (!targetProvider || c.id === targetProvider),
      );
      const nodeProviders = targetProvider
        ? (["antigravity", "codex"].includes(targetProvider) || nodeCustoms.length > 0
            ? [targetProvider]
            : [])
        : ["antigravity", "codex", ...nodeCustoms.map((c) => c.id)];

      const lastSafeAllAt = this.nodeLastSafeAllProbeAt.get(node.id);
      const safeAllRecentlyProbed =
        lastSafeAllAt !== undefined && now - lastSafeAllAt < this.policy.freshnessTtlMs;
      for (const prov of nodeProviders) {
        const rec = this.quotaCache.get(this.quotaKey(node.id, prov));
        if (rec) {
          hasAnyCachedReading = true;
          const inCooldown = Boolean(rec.cooldownUntilMs && now < rec.cooldownUntilMs);
          if (!inCooldown && now - rec.latest.fetchedAt >= this.policy.freshnessTtlMs) {
            hasAnyStaleOrMissingTarget = true;
          }
        } else if (!((prov === "antigravity" || prov === "codex") && safeAllRecentlyProbed)) {
          hasAnyStaleOrMissingTarget = true;
        }
      }
    }

    const runRefresh = async (force: boolean) => {
      const tasks: Array<Promise<void>> = [];
      if (includeHub && hubCustoms.length > 0) {
        tasks.push(this.refreshHubCustomProviders({ provider: targetProvider, force }));
      }
      if (onlineTargetNodes.length > 0) {
        tasks.push(
          this.refreshSafeNativeQuotaForNodes(onlineTargetNodes, {
            provider: targetProvider,
            force,
            deduplicateAcrossNodes: !opts.nodeId,
          }),
        );
      }
      await Promise.all(tasks);
    };

    if (opts.force) {
      await runRefresh(true);
      return this.buildProviderQuotaResponse(opts);
    }

    // True Stale-While-Revalidate (SWR):
    // Whenever any cached/persisted readings exist and `force` is not set, return immediately (<50ms)
    // and kick off coalesced non-blocking background revalidation if any target is stale or missing.
    if (hasAnyCachedReading) {
      if (hasAnyStaleOrMissingTarget) {
        const affectedNodeIds = [
          ...onlineTargetNodes.map((n) => n.id),
          ...(includeHub && hubCustoms.length > 0 ? [HUB_QUOTA_NODE_ID] : []),
        ];
        void runRefresh(false)
          .then(() => {
            if (affectedNodeIds.length > 0) {
              this.broadcastQuotaUpdated(affectedNodeIds);
            }
          })
          .catch(() => undefined);
      }
      return this.buildProviderQuotaResponse(opts);
    }

    // Cold start (zero cached/persisted readings exist for any requested online target):
    // Await the coalesced probe so first-ever cold call gets real readings.
    if (hasAnyStaleOrMissingTarget) {
      await runRefresh(false);
    }

    return this.buildProviderQuotaResponse(opts);
  }

  public async refreshProviderQuota(opts: {
    nodeId?: string;
    provider?: string;
    force?: boolean;
  } = {}): Promise<ProviderQuotaResponse> {
    const targetProvider = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    const isHubOnly = opts.nodeId === HUB_QUOTA_NODE_ID;
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes = isHubOnly
      ? []
      : opts.nodeId
        ? allNodes.filter((n) => n.id === opts.nodeId)
        : allNodes;

    if (opts.nodeId && !isHubOnly && targetNodes.length === 0) {
      throw new CliQuotaHttpError(404, "NODE_NOT_FOUND", `Unknown node: ${opts.nodeId}`);
    }

    if (targetProvider === "claude") {
      // Explicit opt-in manual Claude OAuth check (blocked with 403 if policy disabled)
      if (!this.policy.claudeOAuthManualCheckEnabled) {
        throw new CliQuotaHttpError(
          403,
          "CLAUDE_MANUAL_OAUTH_DISABLED",
          "Claude manual OAuth quota check is disabled. Enable it in Settings first.",
        );
      }
      await Promise.all(targetNodes.map((node) => this.refreshClaudeManualOAuthForNode(node)));
    } else {
      const force = opts.force ?? true;
      const tasks: Array<Promise<void>> = [];
      if (!opts.nodeId || isHubOnly) {
        tasks.push(
          this.refreshHubCustomProviders({
            provider: targetProvider,
            force,
          }),
        );
      }
      if (targetNodes.length > 0) {
        tasks.push(
          this.refreshSafeNativeQuotaForNodes(targetNodes, {
            provider: targetProvider,
            force,
            // Allow explicit per-node `force=true` probing to bypass cross-node dedup;
            // fleet-wide refreshes deduplicate shared accounts across online nodes.
            deduplicateAcrossNodes: !opts.nodeId,
          }),
        );
      }
      await Promise.all(tasks);
    }

    return this.buildProviderQuotaResponse({
      nodeId: opts.nodeId,
      provider: targetProvider,
    });
  }
}
