import { redactSecrets } from "@nous/knowledge";
import {
  CliUpdateResultSchema,
  NodeCliVersionsReportSchema,
  NodeProviderQuotaReportSchema,
  ProviderQuotaPolicySchema,
  type AcpExtensionEventPayload,
  type CliUpdateResult,
  type CliVersionEntry,
  type FleetCliVersionsResponse,
  type NodeCliVersionsReport,
  type Platform,
  type ProviderQuotaNodeStatus,
  type ProviderQuotaPolicy,
  type ProviderQuotaReading,
  type ProviderQuotaResponse,
  type QuotaWindow,
} from "@nous/protocol";
import type { NodeRecord } from "@nous/core-engine";
import type { HubContext } from "../context.js";
import { NodeRpcError } from "../desktop-cua-helpers.js";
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

  return null;
}

function normalizeQuotaProviderId(raw: string | undefined): string {
  const low = (raw ?? "").trim().toLowerCase();
  if (low === "agy" || low === "agy-acp" || low === "antigravity") return "antigravity";
  if (low === "codex" || low === "codex-acp") return "codex";
  if (low === "claude" || low === "claude-acp" || low === "claude-code" || low === "claude-agent-acp") {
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
  if (key === "claude" || key === "claude-agent-acp") {
    return new Set(["claude", "claude-acp", "claude-code", "claude-agent-acp"]);
  }
  if (key === "codex" || key === "codex-acp") {
    return new Set(["codex", "codex-acp"]);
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
  private readonly cliUpdateInFlight = new Set<string>();
  private readonly quotaCache = new Map<string, QuotaCacheRecord>();
  private readonly quotaInFlight = new Map<string, Promise<void>>();
  private readonly nodeQuotaStatus = new Map<string, ProviderQuotaNodeStatus>();
  private policy: ProviderQuotaPolicy;
  private backgroundTimer: NodeJS.Timeout | null = null;
  private readonly backgroundIntervalMs: number;

  constructor(
    private readonly ctx: HubContext,
    opts: HubCliQuotaServiceOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.jitter = opts.jitter ?? Math.random;
    this.policy = this.loadPersistedPolicy(opts.initialPolicy);
    this.backgroundIntervalMs =
      opts.backgroundRefreshIntervalMs === 0
        ? 0
        : Math.max(
            QUOTA_BACKGROUND_MIN_INTERVAL_MS,
            opts.backgroundRefreshIntervalMs ?? this.policy.backgroundRefreshMinIntervalMs,
          );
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
    if (this.backgroundTimer || this.backgroundIntervalMs <= 0) return;
    this.backgroundTimer = setInterval(() => {
      // Only gently refresh safe native CLI adapters (antigravity, codex) while UI clients are subscribed.
      // NEVER background-poll Claude OAuth!
      const subscribedClients =
        this.ctx.uiSockets.clients.size + this.ctx.uiSockets.virtualClientCount;
      if (subscribedClients <= 0) return;
      void this.refreshSafeNativeQuotaForAllOnlineNodes({ force: false }).catch(() => undefined);
    }, this.backgroundIntervalMs);
    this.backgroundTimer.unref();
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
      return await this.enrichNodeCliReport(
        {
          ...parsed,
          nodeId: node.id,
          nodeName: node.name,
        },
        opts.bypassReleaseCache,
      );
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
    try {
      const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
        nodeId,
        "node.cli_update",
        { cli: cliKey, forceIfBusy: Boolean(opts.forceIfBusy) },
        { priority: "control", timeoutMs: 130_000 },
      );
      const parsed = CliUpdateResultSchema.parse(raw);
      return {
        ...parsed,
        nodeId,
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
  }

  private mergeQuotaReadingIntoCache(
    node: NodeRecord,
    incoming: ProviderQuotaReading,
  ): ProviderQuotaReading {
    const now = this.now();
    const provider = normalizeQuotaProviderId(incoming.provider);
    const key = this.quotaKey(node.id, provider);
    const prev = this.quotaCache.get(key);

    const sanitized: ProviderQuotaReading = {
      ...incoming,
      nodeId: node.id,
      nodeName: node.name,
      provider,
      displayName: incoming.displayName || providerDisplayName(provider),
      lastError: incoming.lastError ? redactSecrets(incoming.lastError).slice(0, 512) : null,
    };

    if (sanitized.status === "ok") {
      this.quotaCache.set(key, {
        lastValid: sanitized,
        latest: sanitized,
        consecutive429s: 0,
        cooldownUntilMs: null,
        authCircuitOpen: false,
        failedCredentialFingerprint: null,
      });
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

    return {
      ...latest,
      cooldownUntilMs: record.cooldownUntilMs ?? latest.cooldownUntilMs ?? null,
    };
  }

  private async refreshSafeNativeQuotaForNode(
    node: NodeRecord,
    opts: { provider?: string; force: boolean },
  ): Promise<void> {
    const targetProv = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    if (targetProv === "claude") return; // Never called via safe native path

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

    const providersToCheck = targetProv ? [targetProv] : ["antigravity", "codex"];
    if (!opts.force) {
      const allFresh = providersToCheck.every((p) => {
        const rec = this.quotaCache.get(this.quotaKey(node.id, p));
        return rec !== undefined && now - rec.latest.fetchedAt < this.policy.freshnessTtlMs;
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
      try {
        const raw = await this.ctx.nodeBridge.callNodeRpc<unknown>(
          node.id,
          "node.provider_quota",
          {
            ...(targetProv ? { provider: targetProv } : {}),
            force: opts.force,
            allowManualClaudeOAuth: false,
          },
          { priority: "control", timeoutMs: 30_000 },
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
        for (const p of providersToCheck) {
          this.mergeQuotaReadingIntoCache(node, {
            nodeId: node.id,
            nodeName: node.name,
            provider: p,
            displayName: providerDisplayName(p),
            status: "error",
            source: p === "codex" ? "official_rpc" : "official_cli",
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

  private async refreshSafeNativeQuotaForAllOnlineNodes(opts: { force: boolean }): Promise<void> {
    const onlineNodes = this.ctx.orchestrator
      .listNodes()
      .filter((n) => this.ctx.nodeBridge.isNodeConnected(n.id));
    await Promise.all(
      onlineNodes.map((node) => this.refreshSafeNativeQuotaForNode(node, { force: opts.force })),
    );
  }

  private buildProviderQuotaResponse(filter: {
    nodeId?: string;
    provider?: string;
  }): ProviderQuotaResponse {
    const now = this.now();
    const targetProvider = filter.provider ? normalizeQuotaProviderId(filter.provider) : undefined;
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes = filter.nodeId ? allNodes.filter((n) => n.id === filter.nodeId) : allNodes;

    const readings: ProviderQuotaReading[] = [];
    const nodeStatuses: ProviderQuotaNodeStatus[] = [];

    for (const node of targetNodes) {
      const online = this.ctx.nodeBridge.isNodeConnected(node.id);
      const st = this.nodeQuotaStatus.get(node.id) ?? {
        nodeId: node.id,
        nodeName: node.name,
        status: online ? "ok" : "offline",
        error: null,
      };
      nodeStatuses.push(st);

      const candidateProviders = targetProvider
        ? [targetProvider]
        : ["antigravity", "codex", "claude"];

      for (const prov of candidateProviders) {
        const rec = this.quotaCache.get(this.quotaKey(node.id, prov));
        if (rec) {
          readings.push(this.materializeReading(rec));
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
            provider: prov,
            displayName: providerDisplayName(prov),
            status: "unsupported_by_node",
            source: prov === "codex" ? "official_rpc" : "official_cli",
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
            provider: prov,
            displayName: providerDisplayName(prov),
            status: "offline",
            source: prov === "codex" ? "official_rpc" : "official_cli",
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

    return {
      generatedAt: now,
      policy: this.getPolicy(),
      readings,
      nodeStatuses,
    };
  }

  public async getProviderQuota(opts: {
    nodeId?: string;
    provider?: string;
  } = {}): Promise<ProviderQuotaResponse> {
    const targetProvider = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes = opts.nodeId ? allNodes.filter((n) => n.id === opts.nodeId) : allNodes;

    // On GET, refresh ONLY safe native CLI adapters (antigravity, codex) if stale beyond 5m TTL.
    // NEVER trigger Claude OAuth on GET!
    if (targetProvider !== "claude") {
      await Promise.all(
        targetNodes.map((node) =>
          this.refreshSafeNativeQuotaForNode(node, {
            provider: targetProvider,
            force: false,
          }),
        ),
      );
    }

    return this.buildProviderQuotaResponse(opts);
  }

  public async refreshProviderQuota(opts: {
    nodeId?: string;
    provider?: string;
    force?: boolean;
  } = {}): Promise<ProviderQuotaResponse> {
    const targetProvider = opts.provider ? normalizeQuotaProviderId(opts.provider) : undefined;
    const allNodes = this.ctx.orchestrator.listNodes();
    const targetNodes = opts.nodeId ? allNodes.filter((n) => n.id === opts.nodeId) : allNodes;

    if (opts.nodeId && targetNodes.length === 0) {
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
      await Promise.all(
        targetNodes.map((node) =>
          this.refreshSafeNativeQuotaForNode(node, {
            provider: targetProvider,
            force: opts.force ?? true,
          }),
        ),
      );
    }

    return this.buildProviderQuotaResponse({
      nodeId: opts.nodeId,
      provider: targetProvider,
    });
  }
}
