import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import {
  HUB_QUOTA_NODE_ID,
  NousV1QuotaPayloadSchema,
  type CustomQuotaCommandProviderConfig,
  type CustomQuotaFieldMap,
  type CustomQuotaHttpProviderConfig,
  type CustomQuotaNetworkBoundary,
  type CustomQuotaProviderConfig,
  type CustomQuotaScope,
  type NodeProviderQuotaReport,
  type ProviderQuotaReading,
  type QuotaBucket,
  type QuotaDataSource,
  type QuotaExtraUsage,
  type QuotaWindow,
} from "@nous/protocol";
import {
  compareSemver,
  extractSemverString,
  redactCliOutput,
  type CliExecFn,
} from "./cli-versions.js";
import {
  findExecutableOnPath,
  killProcessTree,
  resolveBundledToolBinDirs,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export const AGY_QUOTA_TIMEOUT_MS = 20_000;
export const CODEX_RPC_INIT_TIMEOUT_MS = 15_000;
export const CODEX_RPC_READ_TIMEOUT_MS = 15_000;
export const CLAUDE_MANUAL_OAUTH_TIMEOUT_MS = 15_000;

/**
 * ACCOUNT-SAFETY POLICY (ZERO-BAN INVARIANT):
 * 1. Antigravity (`agy`): Official unmodified local CLI ONLY (`agy usage --output-format json`
 *    or `agy -p /usage --output-format json --print-timeout 20s`). NEVER extract Google OAuth
 *    tokens or call `cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com`.
 * 2. Codex (`codex`): Official local CLI JSON-RPC `app-server` (`account/rateLimits/read`) ONLY.
 *    NEVER scrape `chatgpt.com/backend-api/wham/usage` or extract tokens from `auth.json`.
 * 3. Claude (`claude`): Passive ACP session readings by default. Optional opt-in manual OAuth
 *    check (`allowManualClaudeOAuth: true`) is strictly user-triggered only (NEVER background
 *    polled, NEVER sweeps multiple inactive accounts, and tokens are never logged or returned).
 * 4. Gemini CLI direct OAuth (`~/.gemini/oauth_creds.json` / `cloudcode-pa.googleapis.com/v1internal:*`):
 *    INTENTIONALLY EXCLUDED to preserve account safety.
 */

export interface ProviderQuotaExecutionConfig {
  /** Safe non-secret execution env overrides (e.g. `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`). Filtered through `sanitizeSubprocessEnv` so Hub/IM/API secrets can never leak. */
  env?: Record<string, string>;
  /** Optional provider CLI args retained for config compatibility (not forwarded to `agy usage`, which rejects `agy acp`-only flags). */
  args?: string[];
}

export interface QuotaProbeContext {
  nodeId: string;
  extraBinDirs?: string[];
  now: () => number;
  lookupExecutable: (name: string, extraDirs?: string[]) => string | null;
  execCli: CliExecFn;
  spawnProcess?: typeof spawn;
  fetchImpl?: typeof fetch;
  homeDir?: string;
  /** Optional explicit opt-in to permit loopback targets (127.0.0.0/8, ::1, localhost) in custom HTTP quota probes (default: false). Cloud metadata & link-local remain always blocked. */
  allowLoopback?: boolean;
  /** Optional explicit opt-in to permit loopback & private LAN targets in custom HTTP quota probes (default: false). Cloud metadata & link-local remain always blocked. */
  allowPrivateNetwork?: boolean;
  /** Optional Hub network boundary (`local_only` | `intranet_only` | `lan` | `lan_with_relay` | `public_only`) to derive consistent loopback/LAN/public SSRF policy while always blocking cloud metadata & link-local. */
  networkBoundary?: CustomQuotaNetworkBoundary;
  /** Optional DNS lookup override for deterministic SSRF testing. */
  lookupDns?: (hostname: string) => Promise<string[]>;
  /** Optional active profile directory to confine `tokenFilePath` and block sibling `~/.nous-profiles/*` access. */
  profileRoot?: string;
  /** Optional explicit list of allowed root directories for `tokenFilePath`. */
  allowedTokenFileRoots?: string[];
  /** Optional per-provider safe execution env/args overrides keyed by quota or ACP provider ID. */
  providerConfigs?: Record<string, ProviderQuotaExecutionConfig>;
  /** Optional stat hook for deterministic testing of binary-stat `--version` cache. */
  statBinary?: (binaryPath: string) => { mtimeMs: number; size: number } | null;
  /** Optional realpath hook for deterministic testing of binary-stat `--version` cache. */
  resolveRealPath?: (binaryPath: string) => string;
}

const MAX_CLI_VERSION_STAT_CACHE_ENTRIES = 128;
const cliVersionStatCache = new Map<string, string>();

/** Clears the in-memory `(resolvedBinaryPath, mtimeMs, size)` CLI `--version` cache (primarily for tests). */
export function clearQuotaCliVersionCache(): void {
  cliVersionStatCache.clear();
}

function resolveBinaryStatCacheKey(
  binaryPath: string,
  ctx: Pick<QuotaProbeContext, "statBinary" | "resolveRealPath">,
): string | null {
  let resolvedPath = binaryPath;
  try {
    resolvedPath = ctx.resolveRealPath ? ctx.resolveRealPath(binaryPath) : realpathSync(binaryPath);
  } catch {
    resolvedPath = resolve(binaryPath);
  }

  let st: { mtimeMs: number; size: number } | null = null;
  if (ctx.statBinary) {
    try {
      st = ctx.statBinary(resolvedPath);
    } catch {
      st = null;
    }
  } else {
    try {
      const fsStat = statSync(resolvedPath);
      if (fsStat.isFile()) {
        st = { mtimeMs: fsStat.mtimeMs, size: fsStat.size };
      }
    } catch {
      st = null;
    }
  }
  if (!st || !Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) {
    return null;
  }
  return `${resolvedPath}\0${Math.trunc(st.mtimeMs)}\0${Math.trunc(st.size)}`;
}

/**
 * Probes `<binary> --version` with an in-memory cache keyed by
 * `(resolvedBinaryPath, stat.mtimeMs, stat.size)` so repeated quota probes skip
 * redundant `--version` subprocess spawns unless the binary changes on disk.
 */
export async function probeCachedCliVersion(
  binaryPath: string,
  ctx: Pick<QuotaProbeContext, "execCli" | "statBinary" | "resolveRealPath">,
  env: NodeJS.ProcessEnv,
  timeoutMs = 6_000,
): Promise<string | null> {
  const cacheKey = resolveBinaryStatCacheKey(binaryPath, ctx);
  if (cacheKey) {
    const hit = cliVersionStatCache.get(cacheKey);
    if (hit !== undefined) {
      return hit;
    }
  }

  const verRes = await ctx.execCli(binaryPath, ["--version"], {
    timeoutMs,
    env,
  });
  const version = extractSemverString(verRes.stdout || verRes.stderr);
  if (cacheKey && version) {
    if (cliVersionStatCache.size >= MAX_CLI_VERSION_STAT_CACHE_ENTRIES) {
      const oldestKey = cliVersionStatCache.keys().next().value;
      if (oldestKey !== undefined) {
        cliVersionStatCache.delete(oldestKey);
      }
    }
    cliVersionStatCache.set(cacheKey, version);
  }
  return version;
}

const NON_SECRET_ACCOUNT_KEYS = [
  "email",
  "account_email",
  "accountEmail",
  "user_email",
  "userEmail",
  "account_id",
  "accountId",
  "user_id",
  "userId",
  "organization_id",
  "organizationId",
] as const;

const LOOKS_LIKE_SECRET_VALUE_RE =
  /^(?:Bearer\s+|sk-(?:ant-|proj-|live-|test-)?|gh[pousr]_|github_pat_|xox[bpar]-|AIza|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/i;

function extractSafeNonSecretAccountHandle(rawJson: unknown): string | null {
  const root = asRecord(rawJson);
  if (!root) return null;
  const candidates: Array<Record<string, unknown>> = [root];
  for (const subKey of ["command", "data", "rateLimits", "rate_limits", "account", "user"]) {
    const sub = asRecord(root[subKey]);
    if (sub) {
      candidates.push(sub);
      const nestedData = asRecord(sub.data);
      if (nestedData) candidates.push(nestedData);
      const nestedAccount = asRecord(sub.account);
      if (nestedAccount) candidates.push(nestedAccount);
      const nestedUser = asRecord(sub.user);
      if (nestedUser) candidates.push(nestedUser);
    }
  }

  for (const obj of candidates) {
    for (const key of NON_SECRET_ACCOUNT_KEYS) {
      const val = obj[key];
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed || trimmed.length > 160) continue;
      if (LOOKS_LIKE_SECRET_VALUE_RE.test(trimmed)) continue;
      if (/\s/.test(trimmed)) continue;
      return trimmed.toLowerCase();
    }
  }
  return null;
}

/**
 * Computes an optional, non-sensitive, irreversible 16-hex-char SHA-256 fingerprint strictly
 * from non-secret account metadata (e.g., hashed non-secret email/account handle) or
 * normalized reset-window signatures (requiring at least one concrete reset timestamp).
 *
 * Security invariant: NEVER reads, hashes, stores, or logs raw API keys, OAuth tokens, or cookies.
 */
export function computeQuotaAccountFingerprint(opts: {
  provider: string;
  rawJson?: unknown;
  planType?: string | null;
  windows?: ReadonlyArray<Pick<QuotaWindow, "id" | "windowMinutes" | "resetsAtMs">>;
  buckets?: ReadonlyArray<Pick<QuotaBucket, "id" | "window" | "resetsAtMs">>;
}): string | null {
  const provider = opts.provider.trim().toLowerCase();
  if (!provider) return null;

  const accountHandle = extractSafeNonSecretAccountHandle(opts.rawJson);
  if (accountHandle) {
    return createHash("sha256")
      .update(`nous-quota-acct-v1:${provider}:id:${accountHandle}`)
      .digest("hex")
      .slice(0, 16);
  }

  const resetParts: string[] = [];
  for (const b of opts.buckets ?? []) {
    if (typeof b.resetsAtMs === "number" && Number.isFinite(b.resetsAtMs) && b.resetsAtMs > 0) {
      const resetMinute = Math.round(b.resetsAtMs / 60_000);
      resetParts.push(`b:${b.id}:${b.window ?? ""}:${resetMinute}`);
    }
  }
  for (const w of opts.windows ?? []) {
    if (typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs) && w.resetsAtMs > 0) {
      const resetMinute = Math.round(w.resetsAtMs / 60_000);
      resetParts.push(`w:${w.id}:${w.windowMinutes ?? ""}:${resetMinute}`);
    }
  }

  if (resetParts.length === 0) {
    return null;
  }

  resetParts.sort();
  const plan = (opts.planType ?? "").trim().toLowerCase();
  const canonical = `plan=${plan}|${resetParts.join(",")}`;
  return createHash("sha256")
    .update(`nous-quota-acct-v1:${provider}:win:${canonical}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Extensible provider quota adapter contract. Future official API-key balance adapters
 * (e.g. DeepSeek `/user/balance`, Mistral `/v1/billing/budget`) can implement this interface
 * and register cleanly alongside native CLI / RPC adapters.
 */
export interface QuotaProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly source: QuotaDataSource;
  readonly supportsBackgroundRefresh: boolean;
  probe(ctx: QuotaProbeContext): Promise<ProviderQuotaReading>;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function parseTimestamp(raw: unknown): { iso: string | null; ms: number | null } {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Distinguish Unix epoch seconds (< 1e12) from milliseconds (>= 1e12)
    const ms = raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0 && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
      const ms = num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
      return { iso: new Date(ms).toISOString(), ms };
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
    return { iso: raw.trim(), ms: null };
  }
  return { iso: null, ms: null };
}

function extractJsonObject(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try extracting the outermost JSON object if the CLI printed a leading notice line
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

const SAFE_QUOTA_ENV_KEYS: ReadonlySet<string> = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "PI_CODING_AGENT_DIR",
]);

function resolveProviderQuotaExecConfig(
  ctx: QuotaProbeContext,
  keys: readonly string[],
): { env: Record<string, string> } {
  const env: Record<string, string> = {};
  const configs = ctx.providerConfigs;
  if (!configs) return { env };

  const lowered = new Map<string, ProviderQuotaExecutionConfig>();
  for (const [k, v] of Object.entries(configs)) {
    if (v) lowered.set(k.trim().toLowerCase(), v);
  }
  for (const key of keys) {
    const cfg = lowered.get(key.toLowerCase());
    if (!cfg?.env) continue;
    for (const [envKey, envVal] of Object.entries(cfg.env)) {
      if (typeof envVal === "string" && envVal.length > 0 && SAFE_QUOTA_ENV_KEYS.has(envKey)) {
        env[envKey] = envVal;
      }
    }
  }
  return { env };
}

/**
 * Inspects only local metadata/presence in `<effectiveCodexHome>/auth.json` and
 * `<effectiveCodexHome>/config.toml` to determine whether Codex is configured for
 * API-key / custom-provider billing rather than ChatGPT OAuth sign-in.
 *
 * Security invariant: NEVER logs, returns, stores, or includes any key/token value anywhere.
 */
export function detectCodexApiKeyAuthMode(homeDir: string, codexHome?: string): boolean {
  const trimmedCodexHome = codexHome?.trim();
  const effectiveCodexHome = trimmedCodexHome
    ? resolve(trimmedCodexHome)
    : join(homeDir, ".codex");

  const authPath = join(effectiveCodexHome, "auth.json");
  if (existsSync(authPath)) {
    try {
      const rawAuth = readFileSync(authPath, "utf-8");
      const auth = asRecord(JSON.parse(rawAuth));
      if (auth) {
        const tokens = asRecord(auth.tokens);
        const hasAccessToken =
          typeof tokens?.access_token === "string" && tokens.access_token.trim().length > 0;
        const hasRefreshToken =
          typeof tokens?.refresh_token === "string" && tokens.refresh_token.trim().length > 0;
        if (hasAccessToken || hasRefreshToken) {
          return false;
        }
        const hasApiKey =
          typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim().length > 0;
        const isApiKeyMode =
          typeof auth.auth_mode === "string" && auth.auth_mode.trim().toLowerCase() === "apikey";
        if (hasApiKey || isApiKeyMode) {
          return true;
        }
      }
    } catch {
      // ignore missing/unreadable/unparseable auth.json
    }
  }

  const configPath = join(effectiveCodexHome, "config.toml");
  if (existsSync(configPath)) {
    try {
      const rawConfig = readFileSync(configPath, "utf-8");
      for (const line of rawConfig.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        // Top-level TOML keys appear only before the first [table] section
        if (trimmed.startsWith("[")) break;
        const match = /^model_provider\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/.exec(trimmed);
        if (match) {
          const providerVal = (match[1] ?? match[2] ?? "").trim().toLowerCase();
          return providerVal.length > 0 && providerVal !== "openai";
        }
      }
    } catch {
      // ignore missing/unreadable config.toml
    }
  }

  return false;
}

/**
 * Selects the official unmodified `agy` CLI subcommand args based on installed version:
 * - `>= 1.5.22`: `["usage", "--output-format", "json"]`
 * - `>= 1.1.11 && < 1.5.22`: `["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"]`
 * - `< 1.1.11`: returns `null` (unsupported)
 */
export function selectAgyUsageArgs(version: string | null): string[] | null {
  if (!version) return ["usage", "--output-format", "json"];
  if ((compareSemver(version, "1.5.22") ?? -1) >= 0) {
    return ["usage", "--output-format", "json"];
  }
  if ((compareSemver(version, "1.1.11") ?? -1) >= 0) {
    return ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"];
  }
  return null;
}

/**
 * Parses `agy usage --output-format json` (and legacy `agy -p /usage --output-format json`) output
 * into normalized quota buckets & summary windows.
 */
export function parseAgyUsageJson(
  rawJson: unknown,
  nodeId: string,
  fetchedAt: number,
): ProviderQuotaReading {
  const root = asRecord(rawJson);
  const commandObj = asRecord(root?.command);
  const dataObj = asRecord(commandObj?.data) ?? asRecord(root?.data) ?? root;

  const groupsRaw = Array.isArray(dataObj?.groups) ? dataObj.groups : [];
  const buckets: QuotaBucket[] = [];
  const windows: QuotaWindow[] = [];

  for (let gIdx = 0; gIdx < groupsRaw.length; gIdx++) {
    const group = asRecord(groupsRaw[gIdx]);
    if (!group) continue;
    const groupName =
      typeof group.name === "string" && group.name.trim()
        ? group.name.trim()
        : typeof group.label === "string" && group.label.trim()
          ? group.label.trim()
          : `Group ${gIdx + 1}`;
    const groupBuckets = Array.isArray(group.buckets) ? group.buckets : [];

    let minRemainingPct: number | null = null;
    let groupResetIso: string | null = null;
    let groupResetMs: number | null = null;

    for (let bIdx = 0; bIdx < groupBuckets.length; bIdx++) {
      const b = asRecord(groupBuckets[bIdx]);
      if (!b) continue;
      const id =
        typeof b.id === "string" && b.id.trim()
          ? b.id.trim()
          : `${groupName.toLowerCase().replace(/\s+/g, "_")}_${bIdx}`;
      const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : id;
      const windowLabel = typeof b.window === "string" && b.window.trim() ? b.window.trim() : undefined;

      let remainingPercent: number | null = null;
      let usedPercent: number | null = null;
      const remFrac =
        typeof b.remaining_fraction === "number"
          ? b.remaining_fraction
          : typeof b.remainingFraction === "number"
            ? b.remainingFraction
            : null;
      if (remFrac !== null && Number.isFinite(remFrac)) {
        const pct = remFrac <= 1 ? remFrac * 100 : remFrac;
        remainingPercent = clampPct(pct);
        usedPercent = clampPct(100 - remainingPercent);
      } else if (typeof b.remaining_percent === "number" && Number.isFinite(b.remaining_percent)) {
        remainingPercent = clampPct(b.remaining_percent);
        usedPercent = clampPct(100 - remainingPercent);
      } else if (typeof b.used_percent === "number" && Number.isFinite(b.used_percent)) {
        usedPercent = clampPct(b.used_percent);
        remainingPercent = clampPct(100 - usedPercent);
      }

      const reset = parseTimestamp(b.reset_time ?? b.resetTime ?? b.resets_at ?? b.resetsAt);
      const exhausted = remainingPercent !== null && remainingPercent <= 0;

      buckets.push({
        id,
        name,
        groupName,
        ...(windowLabel ? { window: windowLabel } : {}),
        remainingPercent,
        usedPercent,
        resetsAt: reset.iso,
        resetsAtMs: reset.ms,
        exhausted,
      });

      if (remainingPercent !== null && (minRemainingPct === null || remainingPercent < minRemainingPct)) {
        minRemainingPct = remainingPercent;
      }
      if (reset.ms !== null && (groupResetMs === null || reset.ms < groupResetMs)) {
        groupResetMs = reset.ms;
        groupResetIso = reset.iso;
      }
    }

    if (minRemainingPct !== null) {
      windows.push({
        id: `agy_group_${gIdx}`,
        label: groupName,
        remainingPercent: minRemainingPct,
        usedPercent: clampPct(100 - minRemainingPct),
        resetsAt: groupResetIso,
        resetsAtMs: groupResetMs,
        exhausted: minRemainingPct <= 0,
      });
    }
  }

  const planType =
    typeof dataObj?.plan === "string"
      ? dataObj.plan
      : typeof dataObj?.tier === "string"
        ? dataObj.tier
        : typeof dataObj?.plan_type === "string"
          ? dataObj.plan_type
          : null;

  const hasData = buckets.length > 0 || windows.length > 0;
  const accountFingerprint = hasData
    ? computeQuotaAccountFingerprint({
        provider: "antigravity",
        rawJson,
        planType,
        windows,
        buckets,
      })
    : null;

  return {
    nodeId,
    provider: "antigravity",
    displayName: "Antigravity",
    status: hasData ? "ok" : "unavailable",
    source: "official_cli",
    planType,
    reason: hasData ? null : "empty_usage_response",
    windows,
    buckets,
    extraUsage: null,
    fetchedAt,
    stale: false,
    staleReason: null,
    lastError: null,
    cooldownUntilMs: null,
    ...(accountFingerprint ? { accountFingerprint } : {}),
  };
}

export class AntigravityCliQuotaAdapter implements QuotaProviderAdapter {
  public readonly id = "antigravity";
  public readonly displayName = "Antigravity";
  public readonly source: QuotaDataSource = "official_cli";
  public readonly supportsBackgroundRefresh = true;

  public async probe(ctx: QuotaProbeContext): Promise<ProviderQuotaReading> {
    const fetchedAt = ctx.now();
    const searchDirs = resolveBundledToolBinDirs({ extraDirs: ctx.extraBinDirs });
    const agyBin = ctx.lookupExecutable("agy", searchDirs);
    if (!agyBin) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "unavailable",
        source: this.source,
        planType: null,
        reason: "cli_not_found",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: null,
      };
    }

    const execCfg = resolveProviderQuotaExecConfig(ctx, ["antigravity", "agy-acp", "agy"]);
    const env = sanitizeSubprocessEnv(process.env, {
      ...execCfg.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });

    const version = await probeCachedCliVersion(agyBin, ctx, env, 6_000);
    const usageArgs = selectAgyUsageArgs(version);
    if (!usageArgs) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "unavailable",
        source: this.source,
        planType: null,
        reason: "cli_version_unsupported",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: `agy ${version ?? "unknown"} does not support JSON usage output (requires >= 1.1.11)`,
      };
    }

    // Never forward `agy acp`-only isolation flags (`--app-data-dir`, `--gemini-dir`) to `agy usage`.
    const usageRes = await ctx.execCli(agyBin, usageArgs, {
      timeoutMs: AGY_QUOTA_TIMEOUT_MS,
      env,
    });
    const parsed = extractJsonObject(usageRes.stdout);
    if (usageRes.exitCode !== 0 && !parsed) {
      const safeErr = redactCliOutput(usageRes.stderr.trim() || usageRes.stdout.trim() || "agy usage failed");
      const notSignedIn = /not signed in|login|authenticate|unauthenticated/i.test(safeErr);
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: notSignedIn ? "unavailable" : "error",
        source: this.source,
        planType: null,
        reason: notSignedIn ? "not_signed_in" : "cli_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: safeErr.slice(0, 512),
      };
    }

    if (!parsed) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_json",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: "Unable to parse JSON response from agy usage command.",
      };
    }

    return parseAgyUsageJson(parsed, ctx.nodeId, fetchedAt);
  }
}

/**
 * Normalizes a Codex `account/rateLimits/read` JSON-RPC result into `ProviderQuotaReading`.
 */
export function parseCodexRateLimitsResult(
  rawResult: unknown,
  nodeId: string,
  fetchedAt: number,
): ProviderQuotaReading {
  const root = asRecord(rawResult);
  const rl = asRecord(root?.rateLimits) ?? asRecord(root?.rate_limits) ?? root;
  if (!rl) {
    return {
      nodeId,
      provider: "codex",
      displayName: "Codex",
      status: "unavailable",
      source: "official_rpc",
      planType: null,
      reason: "empty_rpc_response",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt,
      stale: false,
      lastError: null,
    };
  }

  const windows: QuotaWindow[] = [];

  const describeCodexWindow = (
    windowMinutes: number,
    slot: "primary" | "secondary",
  ): { id: string; label: string } => {
    if (windowMinutes >= 285 && windowMinutes <= 315) {
      return { id: "primary_5h", label: "5h Session" };
    }
    if (windowMinutes >= 9_960 && windowMinutes <= 10_200) {
      return { id: "weekly_7d", label: "7d Weekly" };
    }
    if (windowMinutes >= 40_320 && windowMinutes <= 46_080) {
      return { id: "monthly_30d", label: "Monthly" };
    }
    if (windowMinutes >= 1_440) {
      const days = Math.max(1, Math.round(windowMinutes / 1_440));
      return { id: `${slot}_${days}d`, label: `${days}d Window` };
    }
    if (windowMinutes >= 60) {
      const hours = Math.max(1, Math.round(windowMinutes / 60));
      return { id: `${slot}_${hours}h`, label: `${hours}h Window` };
    }
    return { id: `${slot}_${windowMinutes}m`, label: `${windowMinutes}m Window` };
  };

  const parseWindow = (raw: unknown, slot: "primary" | "secondary", defaultMins: number) => {
    const rec = asRecord(raw);
    if (!rec) return;
    const rawUsed =
      typeof rec.usedPercent === "number"
        ? rec.usedPercent
        : typeof rec.used_percent === "number"
          ? rec.used_percent
          : null;
    const rawRem =
      typeof rec.remainingPercent === "number"
        ? rec.remainingPercent
        : typeof rec.remaining_percent === "number"
          ? rec.remaining_percent
          : null;
    const usedPercent = rawUsed !== null ? clampPct(rawUsed) : rawRem !== null ? clampPct(100 - rawRem) : null;
    const remainingPercent =
      rawRem !== null ? clampPct(rawRem) : usedPercent !== null ? clampPct(100 - usedPercent) : null;
    const windowMinutes =
      typeof rec.windowDurationMins === "number" && rec.windowDurationMins > 0
        ? Math.trunc(rec.windowDurationMins)
        : typeof rec.window_minutes === "number" && rec.window_minutes > 0
          ? Math.trunc(rec.window_minutes)
          : defaultMins;
    const desc = describeCodexWindow(windowMinutes, slot);
    const id = windows.some((w) => w.id === desc.id) ? `${desc.id}_${slot}` : desc.id;
    const reset = parseTimestamp(rec.resetsAt ?? rec.resets_at ?? rec.resetAt ?? rec.reset_at);
    windows.push({
      id,
      label: desc.label,
      windowMinutes,
      usedPercent,
      remainingPercent,
      resetsAt: reset.iso,
      resetsAtMs: reset.ms,
      exhausted: remainingPercent !== null && remainingPercent <= 0,
    });
  };

  parseWindow(rl.primary, "primary", 300);
  parseWindow(rl.secondary, "secondary", 10_080);

  let extraUsage: QuotaExtraUsage | null = null;
  const credits = asRecord(rl.credits);
  if (credits) {
    const balanceRaw =
      typeof credits.balance === "number"
        ? credits.balance
        : typeof credits.balance === "string" && credits.balance.trim()
          ? Number(credits.balance)
          : null;
    extraUsage = {
      available: Boolean(credits.hasCredits ?? credits.has_credits ?? credits.unlimited ?? (balanceRaw !== null && balanceRaw > 0)),
      balance: balanceRaw !== null && Number.isFinite(balanceRaw) ? balanceRaw : null,
      unlimited: Boolean(credits.unlimited),
      currency: typeof credits.currency === "string" ? credits.currency : "credits",
    };
  }

  const planType =
    typeof rl.planType === "string"
      ? rl.planType
      : typeof rl.plan_type === "string"
        ? rl.plan_type
        : typeof root?.planType === "string"
          ? root.planType
          : null;

  const hasData = windows.length > 0 || extraUsage !== null;
  const accountFingerprint = hasData
    ? computeQuotaAccountFingerprint({
        provider: "codex",
        rawJson: rawResult,
        planType,
        windows,
      })
    : null;

  return {
    nodeId,
    provider: "codex",
    displayName: "Codex",
    status: hasData ? "ok" : "unavailable",
    source: "official_rpc",
    planType,
    reason: hasData ? null : "no_rate_limits",
    windows,
    buckets: [],
    extraUsage,
    fetchedAt,
    stale: false,
    lastError: null,
    ...(accountFingerprint ? { accountFingerprint } : {}),
  };
}

export class CodexAppServerQuotaAdapter implements QuotaProviderAdapter {
  public readonly id = "codex";
  public readonly displayName = "Codex";
  public readonly source: QuotaDataSource = "official_rpc";
  public readonly supportsBackgroundRefresh = true;

  public async probe(ctx: QuotaProbeContext): Promise<ProviderQuotaReading> {
    const fetchedAt = ctx.now();
    const searchDirs = resolveBundledToolBinDirs({ extraDirs: ctx.extraBinDirs });
    const codexBin = ctx.lookupExecutable("codex", searchDirs);
    if (!codexBin) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "unavailable",
        source: this.source,
        planType: null,
        reason: "cli_not_found",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: null,
      };
    }

    const execCfg = resolveProviderQuotaExecConfig(ctx, ["codex", "codex-acp"]);
    const effectiveCodexHome =
      execCfg.env.CODEX_HOME || (ctx.homeDir ? undefined : process.env.CODEX_HOME);

    // Fast-path (<1ms): check local auth metadata before spawning `codex app-server`
    // so API-key / custom-provider nodes short-circuit immediately with zero subprocess overhead.
    if (detectCodexApiKeyAuthMode(ctx.homeDir ?? homedir(), effectiveCodexHome)) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "unavailable",
        source: this.source,
        planType: null,
        reason: "api_key_billing",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: null,
      };
    }

    const spawnFn = ctx.spawnProcess ?? spawn;
    let resolved: ReturnType<typeof unwrapWindowsCommandShim>;
    try {
      resolved = unwrapWindowsCommandShim(codexBin, { rejectUnwrappedBatch: true });
    } catch (err) {
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_command_shim",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: redactCliOutput(err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
    const args = [
      ...resolved.argsPrefix,
      "-c",
      "approval_policy=on-request",
      "-c",
      "features.plugins=false",
      "app-server",
    ];
    const env = sanitizeSubprocessEnv(process.env, {
      ...resolved.extraEnv,
      ...execCfg.env,
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });

    const child = spawnFn(resolved.command, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env,
    });

    // Guard stdio pipes against uncaught EPIPE/EOF when codex app-server exits early
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);

    let stderrBuf = "";
    let stdoutBuf = "";
    let closed = false;
    const closePromise = new Promise<void>((res) => {
      child.once("close", () => {
        closed = true;
        res();
      });
      child.once("error", () => {
        closed = true;
        res();
      });
    });

    const cleanupChild = async () => {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (!closed && child.pid) {
        await killProcessTree(child.pid, 1500);
      }
      await Promise.race([closePromise, new Promise<void>((r) => setTimeout(r, 2000))]);
    };

    const pending = new Map<
      number,
      { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    const onLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id !== null && pending.has(id)) {
          const waiter = pending.get(id)!;
          pending.delete(id);
          waiter.resolve(msg);
        }
      } catch {
        // ignore non-JSON diagnostic lines
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      let nl = stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        onLine(line);
        nl = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString();
      }
    });

    const failPending = (err: Error) => {
      for (const [, w] of pending) {
        w.reject(err);
      }
      pending.clear();
    };

    child.once("error", (err) => failPending(err));
    child.once("close", (code) => {
      failPending(
        new Error(
          `codex app-server exited prematurely (code=${code ?? "null"}): ${redactCliOutput(stderrBuf.trim())}`,
        ),
      );
    });

    const sendRpc = (id: number, method: string, params: unknown, timeoutMs: number) =>
      new Promise<Record<string, unknown>>((resolveRpc, rejectRpc) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRpc(new Error(`codex app-server RPC "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolveRpc(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectRpc(err);
          },
        });
        try {
          child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectRpc(err instanceof Error ? err : new Error(String(err)));
        }
      });

    try {
      const initRes = await sendRpc(
        1,
        "initialize",
        { clientInfo: { name: "nous", version: "0.9.0" } },
        CODEX_RPC_INIT_TIMEOUT_MS,
      );
      if (initRes.error) {
        const errRec = asRecord(initRes.error);
        throw new Error(String(errRec?.message ?? "initialize failed"));
      }

      try {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);
      } catch {
        // Child exited before initialized notification; read RPC below will fail cleanly
      }

      const rlRes = await sendRpc(2, "account/rateLimits/read", {}, CODEX_RPC_READ_TIMEOUT_MS);
      if (rlRes.error) {
        const errRec = asRecord(rlRes.error);
        const msg = redactCliOutput(String(errRec?.message ?? "account/rateLimits/read failed"));
        const isChatGptAuthRequired = /chatgpt\s+auth(?:entication)?\s+required/i.test(msg);
        const isApiKey =
          /api[\s_-]?key|usage[\s_-]?based|billing/i.test(msg) ||
          (isChatGptAuthRequired &&
            detectCodexApiKeyAuthMode(
              ctx.homeDir ?? homedir(),
              execCfg.env.CODEX_HOME || (ctx.homeDir ? undefined : process.env.CODEX_HOME),
            ));
        const isUnauth = /not signed in|unauthenticated|login|auth/i.test(msg);
        return {
          nodeId: ctx.nodeId,
          provider: this.id,
          displayName: this.displayName,
          status: "unavailable",
          source: this.source,
          planType: null,
          reason: isApiKey ? "api_key_billing" : isUnauth ? "not_signed_in" : "rpc_error",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: msg.slice(0, 512),
        };
      }

      return parseCodexRateLimitsResult(rlRes.result, ctx.nodeId, fetchedAt);
    } catch (err) {
      const msg = redactCliOutput(err instanceof Error ? err.message : String(err));
      const isApiKey = /api[\s_-]?key/i.test(msg);
      const isUnauth = /not signed in|unauthenticated|login required/i.test(msg);
      return {
        nodeId: ctx.nodeId,
        provider: this.id,
        displayName: this.displayName,
        status: isApiKey || isUnauth ? "unavailable" : "error",
        source: this.source,
        planType: null,
        reason: isApiKey ? "api_key_billing" : isUnauth ? "not_signed_in" : "rpc_failed",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: msg.slice(0, 512),
      };
    } finally {
      await cleanupChild();
    }
  }
}

interface LocalClaudeOAuthCredential {
  accessToken: string;
  fingerprint: string;
}

async function readLocalClaudeOAuthCredential(
  homeDir: string,
  claudeConfigDir?: string,
): Promise<LocalClaudeOAuthCredential | null> {
  const defaultClaudeDir = resolve(join(homeDir, ".claude"));
  const effectiveClaudeDir = claudeConfigDir?.trim()
    ? resolve(claudeConfigDir.trim())
    : defaultClaudeDir;
  const isCustomConfigDir =
    Boolean(claudeConfigDir?.trim()) && effectiveClaudeDir !== defaultClaudeDir;

  // 1. Check <CLAUDE_CONFIG_DIR>/.credentials.json (or ~/.claude/.credentials.json)
  const credPath = join(effectiveClaudeDir, ".credentials.json");
  if (existsSync(credPath)) {
    try {
      const st = statSync(credPath);
      const raw = readFileSync(credPath, "utf-8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const oauth = asRecord(parsed.claudeAiOauth) ?? asRecord(parsed.oauth) ?? parsed;
      const token =
        typeof oauth?.accessToken === "string"
          ? oauth.accessToken.trim()
          : typeof oauth?.access_token === "string"
            ? oauth.access_token.trim()
            : "";
      if (token) {
        const fingerprint = createHash("sha256")
          .update(`file:${Math.trunc(st.mtimeMs)}:${st.size}:`)
          .update(raw)
          .digest("hex")
          .slice(0, 24);
        return { accessToken: token, fingerprint };
      }
    } catch {
      // ignore malformed credential file
    }
  }

  // 2. macOS Keychain fallback (strictly in-memory, never logged or returned; skipped for custom isolated CLAUDE_CONFIG_DIR)
  if (process.platform === "darwin" && !isCustomConfigDir) {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        {
          timeout: 5_000,
          shell: false,
          windowsHide: true,
          env: sanitizeSubprocessEnv(process.env),
        },
      );
      const raw = String(stdout ?? "").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const oauth = asRecord(parsed.claudeAiOauth) ?? parsed;
        const token =
          typeof oauth?.accessToken === "string"
            ? oauth.accessToken.trim()
            : typeof oauth?.access_token === "string"
              ? oauth.access_token.trim()
              : "";
        if (token) {
          const fingerprint = createHash("sha256")
            .update("keychain:")
            .update(raw)
            .digest("hex")
            .slice(0, 24);
          return { accessToken: token, fingerprint };
        }
      }
    } catch {
      // keychain item not found or inaccessible
    }
  }

  return null;
}

export function parseClaudeOAuthUsageResponse(
  raw: unknown,
  nodeId: string,
  fetchedAt: number,
  credentialFingerprint?: string,
): ProviderQuotaReading {
  const root = asRecord(raw) ?? {};
  const windows: QuotaWindow[] = [];
  const buckets: QuotaBucket[] = [];

  const parseUtilWindow = (obj: unknown, id: string, label: string, windowMinutes?: number) => {
    const rec = asRecord(obj);
    if (!rec) return;
    const util =
      typeof rec.utilization === "number"
        ? rec.utilization
        : typeof rec.used_percent === "number"
          ? rec.used_percent
          : null;
    if (util === null || !Number.isFinite(util)) return;
    const usedPercent = clampPct(util);
    const remainingPercent = clampPct(100 - usedPercent);
    const reset = parseTimestamp(rec.resets_at ?? rec.resetsAt);
    windows.push({
      id,
      label,
      ...(windowMinutes ? { windowMinutes } : {}),
      usedPercent,
      remainingPercent,
      resetsAt: reset.iso,
      resetsAtMs: reset.ms,
      exhausted: remainingPercent <= 0,
    });
  };

  parseUtilWindow(root.five_hour, "primary_5h", "5h Session", 300);
  parseUtilWindow(root.seven_day, "secondary_7d", "7d Weekly", 10_080);

  const parseBucket = (obj: unknown, id: string, name: string) => {
    const rec = asRecord(obj);
    if (!rec) return;
    const util = typeof rec.utilization === "number" ? rec.utilization : null;
    if (util === null || !Number.isFinite(util)) return;
    const usedPercent = clampPct(util);
    const remainingPercent = clampPct(100 - usedPercent);
    const reset = parseTimestamp(rec.resets_at ?? rec.resetsAt);
    buckets.push({
      id,
      name,
      window: "7d",
      usedPercent,
      remainingPercent,
      resetsAt: reset.iso,
      resetsAtMs: reset.ms,
      exhausted: remainingPercent <= 0,
    });
  };

  parseBucket(root.seven_day_opus, "seven_day_opus", "Claude Opus (7d)");
  parseBucket(root.seven_day_sonnet, "seven_day_sonnet", "Claude Sonnet (7d)");

  let extraUsage: QuotaExtraUsage | null = null;
  const extraRec = asRecord(root.extra_usage);
  if (extraRec) {
    const isEnabled = Boolean(extraRec.is_enabled ?? extraRec.enabled);
    const used =
      typeof extraRec.used_credits === "number"
        ? extraRec.used_credits
        : typeof extraRec.used === "number"
          ? extraRec.used
          : null;
    const limit =
      typeof extraRec.monthly_limit === "number"
        ? extraRec.monthly_limit
        : typeof extraRec.limit === "number"
          ? extraRec.limit
          : null;
    extraUsage = {
      available: isEnabled,
      used,
      limit,
      balance: limit !== null && used !== null ? Math.max(0, limit - used) : null,
      currency: typeof extraRec.currency === "string" ? extraRec.currency : "usd",
    };
  }

  const hasData = windows.length > 0 || buckets.length > 0;
  const planType = typeof root.plan_type === "string" ? root.plan_type : null;
  const accountFingerprint = hasData
    ? computeQuotaAccountFingerprint({
        provider: "claude",
        rawJson: raw,
        planType,
        windows,
        buckets,
      })
    : null;

  return {
    nodeId,
    provider: "claude",
    displayName: "Claude",
    status: hasData ? "ok" : "unavailable",
    source: "manual_oauth",
    planType,
    reason: hasData ? null : "empty_usage_response",
    windows,
    buckets,
    extraUsage,
    fetchedAt,
    stale: false,
    lastError: null,
    httpStatus: 200,
    ...(credentialFingerprint ? { credentialFingerprint } : {}),
    ...(accountFingerprint ? { accountFingerprint } : {}),
  };
}

/**
 * Opt-in manual-only Claude OAuth quota probe.
 * NEVER called during passive/background probes — only invoked on an explicit owner click
 * when `claudeOAuthManualCheckEnabled === true`.
 */
export async function probeClaudeManualOAuthQuota(
  ctx: QuotaProbeContext,
  opts: { skipIfCredentialFingerprintMatches?: string } = {},
): Promise<ProviderQuotaReading> {
  const fetchedAt = ctx.now();
  const home = ctx.homeDir ?? homedir();
  const execCfg = resolveProviderQuotaExecConfig(ctx, ["claude", "claude-acp"]);
  const claudeConfigDir = execCfg.env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR;
  const cred = await readLocalClaudeOAuthCredential(home, claudeConfigDir);
  if (!cred) {
    return {
      nodeId: ctx.nodeId,
      provider: "claude",
      displayName: "Claude",
      status: "unavailable",
      source: "manual_oauth",
      planType: null,
      reason: "not_signed_in",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt,
      stale: false,
      lastError: "Local Claude OAuth credentials not found on this node.",
    };
  }

  if (
    opts.skipIfCredentialFingerprintMatches &&
    cred.fingerprint === opts.skipIfCredentialFingerprintMatches
  ) {
    return {
      nodeId: ctx.nodeId,
      provider: "claude",
      displayName: "Claude",
      status: "auth_error",
      source: "manual_oauth",
      planType: null,
      reason: "circuit_open_auth",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt,
      stale: false,
      lastError:
        "Claude OAuth circuit breaker is open after a prior 401/403; sign in again locally to refresh credentials.",
      credentialFingerprint: cred.fingerprint,
    };
  }

  const fetchFn = ctx.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLAUDE_MANUAL_OAUTH_TIMEOUT_MS);
  try {
    const resp = await fetchFn("https://api.anthropic.com/api/oauth/usage", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cred.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (resp.status === 429) {
      const retryHeader = resp.headers.get("retry-after");
      let retryAfterSeconds: number | null = null;
      if (retryHeader) {
        const asInt = Number.parseInt(retryHeader.trim(), 10);
        if (Number.isFinite(asInt) && asInt >= 0) {
          retryAfterSeconds = asInt;
        } else {
          const dt = Date.parse(retryHeader);
          if (Number.isFinite(dt)) {
            retryAfterSeconds = Math.max(0, Math.ceil((dt - fetchedAt) / 1000));
          }
        }
      }
      return {
        nodeId: ctx.nodeId,
        provider: "claude",
        displayName: "Claude",
        status: "rate_limited",
        source: "manual_oauth",
        planType: null,
        reason: "rate_limited",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: "Anthropic OAuth usage endpoint returned HTTP 429; backoff applied.",
        httpStatus: 429,
        retryAfterSeconds,
        credentialFingerprint: cred.fingerprint,
      };
    }

    if (resp.status === 401 || resp.status === 403) {
      return {
        nodeId: ctx.nodeId,
        provider: "claude",
        displayName: "Claude",
        status: "auth_error",
        source: "manual_oauth",
        planType: null,
        reason: "circuit_open_auth",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: `Anthropic OAuth usage endpoint returned HTTP ${resp.status}; manual checks paused until local credentials refresh.`,
        httpStatus: resp.status,
        credentialFingerprint: cred.fingerprint,
      };
    }

    if (!resp.ok) {
      return {
        nodeId: ctx.nodeId,
        provider: "claude",
        displayName: "Claude",
        status: "error",
        source: "manual_oauth",
        planType: null,
        reason: "http_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: `Anthropic OAuth usage endpoint returned HTTP ${resp.status}.`,
        httpStatus: resp.status,
        credentialFingerprint: cred.fingerprint,
      };
    }

    const body = (await resp.json()) as unknown;
    return parseClaudeOAuthUsageResponse(body, ctx.nodeId, fetchedAt, cred.fingerprint);
  } catch (err) {
    return {
      nodeId: ctx.nodeId,
      provider: "claude",
      displayName: "Claude",
      status: "error",
      source: "manual_oauth",
      planType: null,
      reason: "network_error",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt,
      stale: false,
      lastError: redactCliOutput(err instanceof Error ? err.message : String(err)).slice(0, 512),
      credentialFingerprint: cred.fingerprint,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createDefaultSafeQuotaAdapters(): QuotaProviderAdapter[] {
  return [new AntigravityCliQuotaAdapter(), new CodexAppServerQuotaAdapter()];
}

// ============================================================================
// Generic Custom Quota Provider Adapters (HTTP JSON & Local Command)
// ============================================================================

const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const MAX_CUSTOM_HTTP_RESPONSE_BYTES = 1024 * 1024;
const MAX_CUSTOM_CMD_STDOUT_BYTES = 512 * 1024;
const MAX_CUSTOM_CMD_STDERR_BYTES = 16 * 1024;

const SENSITIVE_HEADER_NAME_RE =
  /^(?:proxy-)?authorization$|^cookie$|^set-cookie$|token|api[-_]?key|secret|password|credential/i;

function roundAmount(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10_000) / 10_000;
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function scrubCustomSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return redactCliOutput(out);
}

/**
 * Prototype-safe declarative JSON path resolver supporting dot notation and bracket array indices
 * (e.g. `"data.total_credits"`, `"windows[0].remaining"`, `"balance_infos.0.total_balance"`).
 */
export function resolveJsonPath(root: unknown, pathExpr: string | undefined): unknown {
  if (!pathExpr || root === null || root === undefined) return undefined;
  const trimmed = pathExpr.trim();
  if (!trimmed) return undefined;

  const segments: Array<string | number> = [];
  const tokenRe = /([^.[\]]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    if (match[1] !== undefined) {
      const seg = match[1];
      if (seg === "__proto__" || seg === "constructor" || seg === "prototype") {
        return undefined;
      }
      segments.push(seg);
    } else if (match[2] !== undefined) {
      segments.push(Number.parseInt(match[2], 10));
    }
  }
  if (segments.length === 0) return undefined;

  let curr: unknown = root;
  for (const seg of segments) {
    if (curr === null || curr === undefined) return undefined;
    if (Array.isArray(curr)) {
      const idx =
        typeof seg === "number"
          ? seg
          : /^\d+$/.test(seg)
            ? Number.parseInt(seg, 10)
            : -1;
      if (idx < 0 || idx >= curr.length) return undefined;
      curr = curr[idx];
    } else if (typeof curr === "object") {
      const key = String(seg);
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(curr, key)) {
        return undefined;
      }
      curr = (curr as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return curr;
}

export interface CustomQuotaParseMeta {
  nodeId: string;
  scope?: CustomQuotaScope;
  provider: string;
  displayName: string;
  source: Extract<QuotaDataSource, "custom_api" | "custom_command">;
  fetchedAt: number;
}

/**
 * Parses a normalized `nous_v1` JSON payload into a `ProviderQuotaReading`.
 */
export function parseNousV1QuotaPayload(
  raw: unknown,
  meta: CustomQuotaParseMeta,
): ProviderQuotaReading {
  const parsed = NousV1QuotaPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    return {
      nodeId: meta.nodeId,
      ...(meta.scope ? { scope: meta.scope } : {}),
      provider: meta.provider,
      displayName: meta.displayName,
      status: "error",
      source: meta.source,
      planType: null,
      reason: "invalid_response_format",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt: meta.fetchedAt,
      stale: false,
      lastError: redactCliOutput(`Invalid nous_v1 quota payload: ${issueSummary}`).slice(0, 512),
    };
  }

  const data = parsed.data;
  const defaultCurrency = data.currency?.trim() || undefined;
  const windows: QuotaWindow[] = data.windows.map((win, idx) => {
    const limitAmount =
      typeof win.limitAmount === "number" && Number.isFinite(win.limitAmount)
        ? roundAmount(win.limitAmount)
        : null;
    const usedAmount =
      typeof win.usedAmount === "number" && Number.isFinite(win.usedAmount)
        ? roundAmount(win.usedAmount)
        : null;
    let remainingAmount =
      typeof win.remainingAmount === "number" && Number.isFinite(win.remainingAmount)
        ? roundAmount(win.remainingAmount)
        : null;
    if (remainingAmount === null && limitAmount !== null && usedAmount !== null) {
      remainingAmount = Math.max(0, roundAmount(limitAmount - usedAmount));
    }

    let remainingPercent =
      typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent)
        ? clampPct(win.remainingPercent)
        : null;
    let usedPercent =
      typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)
        ? clampPct(win.usedPercent)
        : null;

    if (remainingPercent === null && usedPercent !== null) {
      remainingPercent = clampPct(100 - usedPercent);
    } else if (usedPercent === null && remainingPercent !== null) {
      usedPercent = clampPct(100 - remainingPercent);
    } else if (
      remainingPercent === null &&
      usedPercent === null &&
      remainingAmount !== null &&
      limitAmount !== null &&
      limitAmount > 0
    ) {
      remainingPercent = clampPct((remainingAmount / limitAmount) * 100);
      usedPercent = clampPct(100 - remainingPercent);
    }

    const resetFromIso = parseTimestamp(win.resetsAt);
    const resetMs =
      typeof win.resetsAtMs === "number" && Number.isFinite(win.resetsAtMs)
        ? Math.trunc(win.resetsAtMs)
        : resetFromIso.ms;
    const resetIso =
      resetFromIso.iso ?? (resetMs !== null ? new Date(resetMs).toISOString() : null);

    const hasMonetary = remainingAmount !== null || limitAmount !== null;
    const unit = win.unit?.trim() || (hasMonetary ? defaultCurrency : undefined);
    const exhausted =
      typeof win.exhausted === "boolean"
        ? win.exhausted
        : remainingPercent !== null
          ? remainingPercent <= 0
          : remainingAmount !== null && limitAmount !== null && limitAmount > 0
            ? remainingAmount <= 0
            : false;

    return {
      id: win.id?.trim() || `window_${idx}`,
      label: win.label.trim(),
      ...(win.windowMinutes ? { windowMinutes: win.windowMinutes } : {}),
      usedPercent,
      remainingPercent,
      remainingAmount,
      limitAmount,
      ...(unit ? { unit } : {}),
      resetsAt: resetIso,
      resetsAtMs: resetMs,
      exhausted,
    };
  });

  const buckets = data.buckets ?? [];
  let extraUsage: QuotaExtraUsage | null = null;
  if (data.extraUsage) {
    const eu = data.extraUsage;
    const balance =
      eu.balance !== undefined && eu.balance !== null
        ? roundAmount(eu.balance)
        : eu.limit !== undefined &&
            eu.limit !== null &&
            eu.used !== undefined &&
            eu.used !== null
          ? Math.max(0, roundAmount(eu.limit - eu.used))
          : null;
    extraUsage = {
      available: eu.available,
      balance,
      limit: eu.limit ?? null,
      used: eu.used ?? null,
      currency: eu.currency?.trim() || defaultCurrency,
      ...(eu.unlimited !== undefined ? { unlimited: eu.unlimited } : {}),
    };
  }

  const hasAnyData = windows.length > 0 || buckets.length > 0 || extraUsage !== null;
  return {
    nodeId: meta.nodeId,
    ...(meta.scope ? { scope: meta.scope } : {}),
    provider: meta.provider,
    displayName: meta.displayName,
    status: hasAnyData ? "ok" : "unavailable",
    source: meta.source,
    planType: data.planType?.trim() || null,
    reason: hasAnyData ? null : "empty_usage_response",
    windows,
    buckets,
    extraUsage,
    fetchedAt: meta.fetchedAt,
    stale: false,
    lastError: null,
  };
}

/**
 * Extracts normalized quota readings from arbitrary JSON API responses using declarative dot-path mappings.
 */
export function parseMappedQuotaPayload(
  raw: unknown,
  fieldMap: CustomQuotaFieldMap,
  meta: CustomQuotaParseMeta,
): ProviderQuotaReading {
  const currencyRaw = fieldMap.currency ? resolveJsonPath(raw, fieldMap.currency) : undefined;
  const currency =
    typeof currencyRaw === "string" && currencyRaw.trim()
      ? currencyRaw.trim()
      : fieldMap.defaultCurrency?.trim() || undefined;
  const unitRaw = fieldMap.unit ? resolveJsonPath(raw, fieldMap.unit) : undefined;
  const unit =
    typeof unitRaw === "string" && unitRaw.trim() ? unitRaw.trim() : currency;
  const planRaw = fieldMap.planType ? resolveJsonPath(raw, fieldMap.planType) : undefined;
  const planType =
    typeof planRaw === "string" && planRaw.trim() ? planRaw.trim() : null;

  const extraBal = toFiniteNumber(resolveJsonPath(raw, fieldMap.extraUsageBalance));
  const extraLim = toFiniteNumber(resolveJsonPath(raw, fieldMap.extraUsageLimit));
  const extraUsed = toFiniteNumber(resolveJsonPath(raw, fieldMap.extraUsageUsed));
  const extraCurRaw = fieldMap.extraUsageCurrency
    ? resolveJsonPath(raw, fieldMap.extraUsageCurrency)
    : undefined;
  const extraCurrency =
    typeof extraCurRaw === "string" && extraCurRaw.trim() ? extraCurRaw.trim() : currency;

  let extraUsage: QuotaExtraUsage | null = null;
  if (extraBal !== null || extraLim !== null || extraUsed !== null) {
    const computedBal =
      extraBal !== null
        ? roundAmount(extraBal)
        : extraLim !== null && extraUsed !== null
          ? Math.max(0, roundAmount(extraLim - extraUsed))
          : null;
    extraUsage = {
      available: true,
      balance: computedBal,
      limit: extraLim !== null ? roundAmount(extraLim) : null,
      used: extraUsed !== null ? roundAmount(extraUsed) : null,
      ...(extraCurrency ? { currency: extraCurrency } : {}),
    };
  }

  // Optional array-of-windows delegation when windowsPath is configured
  if (fieldMap.windowsPath) {
    const resolvedWindows = resolveJsonPath(raw, fieldMap.windowsPath);
    if (Array.isArray(resolvedWindows)) {
      return parseNousV1QuotaPayload(
        {
          planType,
          currency,
          windows: resolvedWindows,
          extraUsage,
        },
        meta,
      );
    }
  }

  const usedAmountRaw = toFiniteNumber(resolveJsonPath(raw, fieldMap.usedAmount));
  const remainingAmountRaw = toFiniteNumber(resolveJsonPath(raw, fieldMap.remainingAmount));
  const limitAmountRaw = toFiniteNumber(resolveJsonPath(raw, fieldMap.limitAmount));
  const usedPctRaw = toFiniteNumber(resolveJsonPath(raw, fieldMap.usedPercent));
  const remPctRaw = toFiniteNumber(resolveJsonPath(raw, fieldMap.remainingPercent));
  const resetRaw = fieldMap.resetsAt ? resolveJsonPath(raw, fieldMap.resetsAt) : undefined;
  const reset = parseTimestamp(resetRaw);

  const limitAmount = limitAmountRaw !== null ? Math.max(0, roundAmount(limitAmountRaw)) : null;
  const usedAmount = usedAmountRaw !== null ? Math.max(0, roundAmount(usedAmountRaw)) : null;
  let remainingAmount =
    remainingAmountRaw !== null ? Math.max(0, roundAmount(remainingAmountRaw)) : null;
  if (remainingAmount === null && limitAmount !== null && usedAmount !== null) {
    remainingAmount = Math.max(0, roundAmount(limitAmount - usedAmount));
  }

  let remainingPercent = remPctRaw !== null ? clampPct(remPctRaw) : null;
  let usedPercent = usedPctRaw !== null ? clampPct(usedPctRaw) : null;
  if (remainingPercent === null && usedPercent !== null) {
    remainingPercent = clampPct(100 - usedPercent);
  } else if (usedPercent === null && remainingPercent !== null) {
    usedPercent = clampPct(100 - remainingPercent);
  } else if (
    remainingPercent === null &&
    usedPercent === null &&
    remainingAmount !== null &&
    limitAmount !== null &&
    limitAmount > 0
  ) {
    remainingPercent = clampPct((remainingAmount / limitAmount) * 100);
    usedPercent = clampPct(100 - remainingPercent);
  }

  const windows: QuotaWindow[] = [];
  if (
    remainingAmount !== null ||
    limitAmount !== null ||
    remainingPercent !== null ||
    usedPercent !== null
  ) {
    const hasMonetary = remainingAmount !== null || limitAmount !== null;
    const exhausted =
      remainingPercent !== null
        ? remainingPercent <= 0
        : remainingAmount !== null && limitAmount !== null && limitAmount > 0
          ? remainingAmount <= 0
          : false;
    windows.push({
      id: "mapped_primary",
      label: fieldMap.windowLabel?.trim() || (hasMonetary ? "Credit Balance" : "Quota"),
      usedPercent,
      remainingPercent,
      remainingAmount,
      limitAmount,
      ...(hasMonetary && unit ? { unit } : {}),
      resetsAt: reset.iso,
      resetsAtMs: reset.ms,
      exhausted,
    });
  }

  const hasAnyData = windows.length > 0 || extraUsage !== null;
  return {
    nodeId: meta.nodeId,
    ...(meta.scope ? { scope: meta.scope } : {}),
    provider: meta.provider,
    displayName: meta.displayName,
    status: hasAnyData ? "ok" : "unavailable",
    source: meta.source,
    planType,
    reason: hasAnyData ? null : "mapped_fields_empty",
    windows,
    buckets: [],
    extraUsage,
    fetchedAt: meta.fetchedAt,
    stale: false,
    lastError: null,
  };
}

function isPathInsideRootForQuota(targetPath: string, rootPath: string): boolean {
  const isWin =
    process.platform === "win32" ||
    /^[a-zA-Z]:[\\/]/.test(targetPath) ||
    /^[a-zA-Z]:[\\/]/.test(rootPath);
  const pathMod = isWin ? win32 : posix;
  const cmpRoot = isWin ? rootPath.toLowerCase() : rootPath;
  const cmpTarget = isWin ? targetPath.toLowerCase() : targetPath;
  const rel = pathMod.relative(cmpRoot, cmpTarget);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${pathMod.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !pathMod.isAbsolute(rel) &&
      !/^[a-zA-Z]:/.test(rel))
  );
}

function tryRealpathForQuota(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isDisallowedTokenFilePath(
  realPath: string,
  opts: {
    homeDir?: string;
    profileRoot?: string;
    allowedTokenFileRoots?: string[];
  },
): boolean {
  const allowedRoots = (opts.allowedTokenFileRoots ?? []).map((r) => r.trim()).filter(Boolean);
  if (allowedRoots.length > 0) {
    const insideAllowed = allowedRoots.some((root) =>
      isPathInsideRootForQuota(realPath, tryRealpathForQuota(root)),
    );
    if (!insideAllowed) {
      return true;
    }
  }

  const cleanProfileRoot = opts.profileRoot?.trim()
    ? tryRealpathForQuota(opts.profileRoot.trim())
    : null;
  if (cleanProfileRoot && allowedRoots.length === 0) {
    if (!isPathInsideRootForQuota(realPath, cleanProfileRoot)) {
      return true;
    }
  }

  const home = tryRealpathForQuota(opts.homeDir ?? homedir());
  const forbiddenHomeTargets = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".docker"),
    join(home, ".npmrc"),
    join(home, ".netrc"),
    join(home, ".pypirc"),
  ];
  for (const forbidden of forbiddenHomeTargets) {
    if (isPathInsideRootForQuota(realPath, tryRealpathForQuota(forbidden))) {
      return true;
    }
  }

  // Block sibling `~/.nous-profiles/*` outside the active profile
  const profilesRoot = tryRealpathForQuota(join(home, ".nous-profiles"));
  if (isPathInsideRootForQuota(realPath, profilesRoot)) {
    if (cleanProfileRoot) {
      if (!isPathInsideRootForQuota(realPath, cleanProfileRoot)) {
        return true;
      }
    } else if (allowedRoots.length === 0) {
      return true;
    }
  }

  // Block sensitive Unix system files/pseudo-filesystems
  if (process.platform !== "win32") {
    const forbiddenSystemPaths = ["/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/passwd", "/proc", "/sys", "/dev"];
    for (const sysPath of forbiddenSystemPaths) {
      if (isPathInsideRootForQuota(realPath, sysPath)) {
        return true;
      }
    }
  }

  return false;
}

function parseQuotaIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseQuotaIpv6Words(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!noZone) return null;
  let normalized = noZone;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseQuotaIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(Number.parseInt(g, 16));
  }
  return words;
}

function extractQuotaEmbeddedIpv4(w: number[]): [number, number, number, number] | null {
  const isV4Mapped = w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff;
  const isV4Compat = w.slice(0, 6).every((x) => x === 0) && (w[6]! !== 0 || w[7]! > 1);
  const isNat64 = w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0);
  if (!isV4Mapped && !isV4Compat && !isNat64) return null;
  return [
    (w[6]! >> 8) & 0xff,
    w[6]! & 0xff,
    (w[7]! >> 8) & 0xff,
    w[7]! & 0xff,
  ];
}

function isAlwaysBlockedQuotaIpv4(a: number, b: number, c: number, d: number): boolean {
  // 0.0.0.0/8 (unspecified), 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS),
  // 100.100.100.200 (Alibaba Cloud IMDS), >= 224 (multicast / reserved)
  return (
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200) ||
    a >= 224
  );
}

function isAlwaysBlockedQuotaMetadataHost(host: string): boolean {
  return (
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "metadata.azure.internal" ||
    host === "instance-data" ||
    host.startsWith("instance-data.") ||
    host.endsWith(".instance-data")
  );
}

export function isAlwaysBlockedQuotaIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipVer = isIP(cleaned);
  if (ipVer === 4) {
    const octets = parseQuotaIpv4Octets(cleaned);
    return !octets || isAlwaysBlockedQuotaIpv4(octets[0], octets[1], octets[2], octets[3]);
  }
  if (ipVer === 6) {
    const w = parseQuotaIpv6Words(cleaned);
    if (!w) return true;
    if (w.every((x) => x === 0)) return true; // :: unspecified
    if ((w[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((w[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if (
      w[0] === 0xfd00 &&
      w[1] === 0x0ec2 &&
      w[2] === 0 &&
      w[3] === 0 &&
      w[4] === 0 &&
      w[5] === 0 &&
      w[6] === 0 &&
      w[7] === 0x0254
    ) {
      return true;
    }
    // Deprecated IPv4-translated SIIT prefix ::ffff:0:0:0/96
    if (w.slice(0, 4).every((x) => x === 0) && w[4] === 0xffff && w[5] === 0) return true;
    const embedded = extractQuotaEmbeddedIpv4(w);
    if (embedded && isAlwaysBlockedQuotaIpv4(embedded[0], embedded[1], embedded[2], embedded[3])) {
      return true;
    }
    return false;
  }
  return false;
}

function isLoopbackQuotaIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipVer = isIP(cleaned);
  if (ipVer === 4) {
    const octets = parseQuotaIpv4Octets(cleaned);
    return Boolean(octets && octets[0] === 127);
  }
  if (ipVer === 6) {
    const w = parseQuotaIpv6Words(cleaned);
    if (!w) return false;
    if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true;
    const embedded = extractQuotaEmbeddedIpv4(w);
    return Boolean(embedded && embedded[0] === 127);
  }
  return false;
}

function isPrivateLanQuotaIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipVer = isIP(cleaned);
  const checkPrivateV4 = (a: number, b: number): boolean =>
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
  if (ipVer === 4) {
    const octets = parseQuotaIpv4Octets(cleaned);
    return Boolean(octets && checkPrivateV4(octets[0], octets[1]));
  }
  if (ipVer === 6) {
    const w = parseQuotaIpv6Words(cleaned);
    if (!w) return false;
    // fc00::/7 Unique Local Address (fd00:ec2::254 is already always-blocked above)
    if ((w[0]! & 0xfe00) === 0xfc00) return true;
    const embedded = extractQuotaEmbeddedIpv4(w);
    return Boolean(embedded && checkPrivateV4(embedded[0], embedded[1]));
  }
  return false;
}

function isIntranetQuotaHostname(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (!host.includes(".")) return true;
  return (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".intranet") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".home.arpa")
  );
}

interface ResolvedQuotaSsrfPolicy {
  allowLoopback: boolean;
  allowPrivateNetwork: boolean;
  allowPublic: boolean;
}

export function resolveQuotaSsrfPolicy(
  ctx: Pick<QuotaProbeContext, "networkBoundary" | "allowLoopback" | "allowPrivateNetwork">,
): ResolvedQuotaSsrfPolicy {
  switch (ctx.networkBoundary) {
    case "local_only":
      return { allowLoopback: true, allowPrivateNetwork: false, allowPublic: false };
    case "intranet_only":
      return { allowLoopback: true, allowPrivateNetwork: true, allowPublic: false };
    case "lan":
    case "lan_with_relay":
      return { allowLoopback: true, allowPrivateNetwork: true, allowPublic: true };
    case "public_only":
      return { allowLoopback: false, allowPrivateNetwork: false, allowPublic: true };
    default: {
      const allowPrivate = ctx.allowPrivateNetwork === true;
      const allowLoopback = ctx.allowLoopback === true || allowPrivate;
      return { allowLoopback, allowPrivateNetwork: allowPrivate, allowPublic: true };
    }
  }
}

function evaluateQuotaIpAgainstPolicy(
  ip: string,
  policy: ResolvedQuotaSsrfPolicy,
  viaDns: boolean,
): { ok: true } | { ok: false; reason: string; message: string } {
  if (isAlwaysBlockedQuotaIp(ip)) {
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: viaDns
        ? "Custom quota endpoint hostname resolved to a blocked cloud metadata, link-local, or unspecified IP address."
        : "Custom quota endpoint targets a blocked cloud metadata, link-local, or unspecified IP address.",
    };
  }
  if (isLoopbackQuotaIp(ip)) {
    if (!policy.allowLoopback) {
      return {
        ok: false,
        reason: "ssrf_blocked",
        message: viaDns
          ? "Custom quota endpoint hostname resolved to a blocked loopback IP address."
          : "Custom quota endpoint targets a blocked loopback IP address.",
      };
    }
    return { ok: true };
  }
  if (isPrivateLanQuotaIp(ip)) {
    if (!policy.allowPrivateNetwork) {
      return {
        ok: false,
        reason: "ssrf_blocked",
        message: viaDns
          ? "Custom quota endpoint hostname resolved to a blocked private network IP address."
          : "Custom quota endpoint targets a blocked private network IP address.",
      };
    }
    return { ok: true };
  }
  if (!policy.allowPublic) {
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: viaDns
        ? "Custom quota endpoint hostname resolved to a public IP address blocked by the active network boundary."
        : "Custom quota endpoint targets a public IP address blocked by the active network boundary.",
    };
  }
  return { ok: true };
}

async function checkQuotaUrlSsrf(
  parsedUrl: URL,
  ctx: QuotaProbeContext,
): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
  const policy = resolveQuotaSsrfPolicy(ctx);
  const rawHost = parsedUrl.hostname.trim().toLowerCase().replace(/\.+$/, "");
  const hostNoBrackets = rawHost.replace(/^\[|\]$/g, "");
  if (!hostNoBrackets) {
    return { ok: false, reason: "ssrf_blocked", message: "Custom quota URL hostname is empty." };
  }

  // Always block cloud metadata hostnames regardless of loopback/private/boundary allowance
  if (isAlwaysBlockedQuotaMetadataHost(hostNoBrackets)) {
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: "Custom quota endpoint targets a blocked cloud metadata host.",
    };
  }

  if (isIP(hostNoBrackets) !== 0) {
    return evaluateQuotaIpAgainstPolicy(hostNoBrackets, policy, false);
  }

  const isLocalhostName =
    hostNoBrackets === "localhost" || hostNoBrackets.endsWith(".localhost");
  if (isLocalhostName) {
    if (!policy.allowLoopback) {
      return {
        ok: false,
        reason: "ssrf_blocked",
        message: "Custom quota endpoint targets a blocked loopback host.",
      };
    }
    if (ctx.lookupDns) {
      let resolvedIps: string[];
      try {
        resolvedIps = await ctx.lookupDns(hostNoBrackets);
      } catch {
        return {
          ok: false,
          reason: "dns_error",
          message: "Unable to resolve custom quota endpoint hostname.",
        };
      }
      for (const ip of resolvedIps) {
        const res = evaluateQuotaIpAgainstPolicy(ip, policy, true);
        if (!res.ok) return res;
      }
    }
    return { ok: true };
  }

  // Boundary host checks before/without DNS resolution (e.g. deterministic mocked fetch tests)
  if (!policy.allowPublic && !policy.allowPrivateNetwork) {
    // local_only permits loopback hostnames/IPs only
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: "Custom quota endpoint host is blocked under local_only network boundary (loopback targets only).",
    };
  }
  if (!policy.allowPublic && !isIntranetQuotaHostname(hostNoBrackets) && !ctx.lookupDns && ctx.fetchImpl) {
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: "Custom quota endpoint host is blocked under intranet_only network boundary.",
    };
  }

  // Always resolve DNS when using real network fetch or when an explicit DNS resolver hook is supplied,
  // even when loopback/private LAN is permitted, so DNS rebinding to cloud IMDS/link-local is always caught.
  if (ctx.lookupDns || !ctx.fetchImpl) {
    let resolvedIps: string[];
    try {
      if (ctx.lookupDns) {
        resolvedIps = await ctx.lookupDns(hostNoBrackets);
      } else {
        const records = await dnsLookup(hostNoBrackets, { all: true, verbatim: true });
        resolvedIps = records.map((r) => r.address);
      }
    } catch {
      return {
        ok: false,
        reason: "dns_error",
        message: "Unable to resolve custom quota endpoint hostname.",
      };
    }

    if (resolvedIps.length === 0) {
      return {
        ok: false,
        reason: "dns_error",
        message: "Custom quota endpoint hostname resolved to no IP addresses.",
      };
    }
    for (const ip of resolvedIps) {
      const res = evaluateQuotaIpAgainstPolicy(ip, policy, true);
      if (!res.ok) return res;
    }
  }

  return { ok: true };
}

async function readResponseTextWithByteLimit(
  resp: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<{ ok: true; text: string } | { ok: false; reason: "response_too_large" }> {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            controller.abort();
            return { ok: false, reason: "response_too_large" };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf-8") };
  }

  const text = await resp.text();
  if (Buffer.byteLength(text, "utf-8") > maxBytes) {
    return { ok: false, reason: "response_too_large" };
  }
  return { ok: true, text };
}

function readSecretTokenFileInMemory(
  filePath: string,
  opts: {
    homeDir?: string;
    profileRoot?: string;
    allowedTokenFileRoots?: string[];
  } = {},
): { token: string } | { errorCode: string } {
  try {
    if (!filePath || filePath.includes("\0")) {
      return { errorCode: "INVALID_TOKEN_PATH" };
    }
    const realPath = realpathSync(filePath);
    if (isDisallowedTokenFilePath(realPath, opts)) {
      return { errorCode: "TOKEN_FILE_FORBIDDEN" };
    }
    const st = statSync(realPath);
    if (!st.isFile()) {
      return { errorCode: "NOT_A_FILE" };
    }
    if (st.size > MAX_TOKEN_FILE_BYTES) {
      return { errorCode: "FILE_TOO_LARGE" };
    }
    const raw = readFileSync(realPath, "utf-8").trim();
    if (!raw) {
      return { errorCode: "EMPTY_TOKEN_FILE" };
    }
    if (/[\r\n\0]/.test(raw)) {
      return { errorCode: "INVALID_TOKEN_CHARS" };
    }
    return { token: raw };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { errorCode: typeof code === "string" && code ? code : "READ_FAILED" };
  }
}

export class GenericHttpQuotaAdapter implements QuotaProviderAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public readonly source: QuotaDataSource = "custom_api";
  public readonly supportsBackgroundRefresh = true;

  constructor(private readonly config: CustomQuotaHttpProviderConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
  }

  public async probe(ctx: QuotaProbeContext): Promise<ProviderQuotaReading> {
    const fetchedAt = ctx.now();
    const meta: CustomQuotaParseMeta = {
      nodeId: ctx.nodeId,
      scope: this.config.scope,
      provider: this.config.id,
      displayName: this.config.displayName,
      source: "custom_api",
      fetchedAt,
    };

    // Defense-in-depth protocol validation
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(this.config.url);
    } catch {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_url",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: "Custom quota provider URL is invalid.",
      };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_url_protocol",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: "Only http:// and https:// URLs are allowed for custom quota providers.",
      };
    }

    const ssrfCheck = await checkQuotaUrlSsrf(parsedUrl, ctx);
    if (!ssrfCheck.ok) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: ssrfCheck.reason,
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: ssrfCheck.message,
      };
    }

    const secretsToScrub: string[] = [];
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (this.config.headers) {
      for (const [k, v] of Object.entries(this.config.headers)) {
        headers[k] = v;
        if (SENSITIVE_HEADER_NAME_RE.test(k) && v.trim()) {
          secretsToScrub.push(v.trim());
          // Also scrub bare token after "Bearer " / "Basic "
          const stripped = v.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, "");
          if (stripped && stripped !== v.trim()) {
            secretsToScrub.push(stripped);
          }
        }
      }
    }

    const auth = this.config.auth;
    if (auth && (auth.type === "bearer_file" || auth.type === "header_file")) {
      const tokenPath = auth.tokenFilePath ?? "";
      const readRes = readSecretTokenFileInMemory(tokenPath, {
        homeDir: ctx.homeDir,
        profileRoot: ctx.profileRoot,
        allowedTokenFileRoots: ctx.allowedTokenFileRoots,
      });
      if ("errorCode" in readRes) {
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "auth_error",
          source: this.source,
          planType: null,
          reason: "token_file_error",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: `Unable to read auth token file (${readRes.errorCode}).`,
        };
      }
      secretsToScrub.push(readRes.token);
      if (auth.type === "bearer_file") {
        headers.Authorization = `Bearer ${readRes.token}`;
      } else if (auth.headerName) {
        headers[auth.headerName] = readRes.token;
      }
    }

    if (
      this.config.method === "POST" &&
      this.config.body !== undefined &&
      !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
    ) {
      headers["Content-Type"] = "application/json";
    }

    const fetchFn = ctx.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const resp = await fetchFn(parsedUrl.toString(), {
        method: this.config.method,
        headers,
        redirect: "error",
        ...(this.config.method === "POST" && this.config.body !== undefined
          ? { body: this.config.body }
          : {}),
        signal: controller.signal,
      });

      if (resp.status === 429) {
        const retryHeader = resp.headers.get("retry-after");
        let retryAfterSeconds: number | null = null;
        if (retryHeader) {
          const asInt = Number.parseInt(retryHeader.trim(), 10);
          if (Number.isFinite(asInt) && asInt >= 0) {
            retryAfterSeconds = asInt;
          } else {
            const dt = Date.parse(retryHeader);
            if (Number.isFinite(dt)) {
              retryAfterSeconds = Math.max(0, Math.ceil((dt - fetchedAt) / 1000));
            }
          }
        }
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "rate_limited",
          source: this.source,
          planType: null,
          reason: "rate_limited",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: "Custom quota endpoint returned HTTP 429; backoff applied.",
          httpStatus: 429,
          retryAfterSeconds,
        };
      }

      if (resp.status === 401 || resp.status === 403) {
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "auth_error",
          source: this.source,
          planType: null,
          reason: "http_auth_error",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: `Custom quota endpoint returned HTTP ${resp.status}.`,
          httpStatus: resp.status,
        };
      }

      const readResult = await readResponseTextWithByteLimit(
        resp,
        MAX_CUSTOM_HTTP_RESPONSE_BYTES,
        controller,
      );
      if (!readResult.ok) {
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "error",
          source: this.source,
          planType: null,
          reason: "response_too_large",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: "Custom quota endpoint response exceeded 1 MiB limit.",
          httpStatus: resp.status,
        };
      }
      const rawText = readResult.text;

      if (!resp.ok) {
        const snippet = scrubCustomSecrets(rawText.trim(), secretsToScrub).slice(0, 240);
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "error",
          source: this.source,
          planType: null,
          reason: "http_error",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: snippet
            ? `Custom quota endpoint returned HTTP ${resp.status}: ${snippet}`
            : `Custom quota endpoint returned HTTP ${resp.status}.`,
          httpStatus: resp.status,
        };
      }

      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return {
          nodeId: ctx.nodeId,
          scope: this.config.scope,
          provider: this.id,
          displayName: this.displayName,
          status: "error",
          source: this.source,
          planType: null,
          reason: "invalid_json",
          windows: [],
          buckets: [],
          extraUsage: null,
          fetchedAt,
          stale: false,
          lastError: "Custom quota endpoint did not return valid JSON.",
          httpStatus: resp.status,
        };
      }

      const reading =
        this.config.responseFormat === "mapped" && this.config.fieldMap
          ? parseMappedQuotaPayload(body, this.config.fieldMap, meta)
          : parseNousV1QuotaPayload(body, meta);

      return {
        ...reading,
        httpStatus: resp.status,
        ...(reading.lastError
          ? { lastError: scrubCustomSecrets(reading.lastError, secretsToScrub).slice(0, 512) }
          : {}),
      };
    } catch (err) {
      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        controller.signal.aborted;
      const safeErr = scrubCustomSecrets(
        err instanceof Error ? err.message : String(err),
        secretsToScrub,
      ).slice(0, 512);
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: isAbort ? "timeout" : "network_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: isAbort
          ? `Custom quota HTTP request timed out after ${this.config.timeoutMs}ms.`
          : safeErr,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export class GenericCommandQuotaAdapter implements QuotaProviderAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public readonly source: QuotaDataSource = "custom_command";
  public readonly supportsBackgroundRefresh = true;

  constructor(private readonly config: CustomQuotaCommandProviderConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
  }

  public async probe(ctx: QuotaProbeContext): Promise<ProviderQuotaReading> {
    const fetchedAt = ctx.now();
    const meta: CustomQuotaParseMeta = {
      nodeId: ctx.nodeId,
      scope: this.config.scope,
      provider: this.id,
      displayName: this.displayName,
      source: "custom_command",
      fetchedAt,
    };

    const rawCmd = this.config.command.trim();
    const isExplicitPath = rawCmd.includes("/") || rawCmd.includes("\\");
    let resolvedBin: string | null = null;
    if (isExplicitPath) {
      resolvedBin = existsSync(rawCmd) ? rawCmd : null;
    } else {
      const searchDirs = resolveBundledToolBinDirs({ extraDirs: ctx.extraBinDirs });
      resolvedBin = ctx.lookupExecutable(rawCmd, searchDirs);
    }

    if (!resolvedBin) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "unavailable",
        source: this.source,
        planType: null,
        reason: "command_not_found",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: `Custom quota command not found: ${redactCliOutput(rawCmd)}`,
      };
    }

    const spawnFn = ctx.spawnProcess ?? spawn;
    let unwrapped: ReturnType<typeof unwrapWindowsCommandShim>;
    try {
      unwrapped = unwrapWindowsCommandShim(resolvedBin, { rejectUnwrappedBatch: true });
    } catch (err) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_command_shim",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: redactCliOutput(err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
    const env = sanitizeSubprocessEnv(process.env, {
      ...unwrapped.extraEnv,
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });

    const child = spawnFn(unwrapped.command, [...unwrapped.argsPrefix, ...this.config.args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env,
    });
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);

    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;
    const state: { closed: boolean; spawnErr: Error | null; exitCode: number | null } = {
      closed: false,
      spawnErr: null,
      exitCode: null,
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdoutBuf.length < MAX_CUSTOM_CMD_STDOUT_BYTES) {
        stdoutBuf += chunk.toString().slice(0, MAX_CUSTOM_CMD_STDOUT_BYTES - stdoutBuf.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBuf.length < MAX_CUSTOM_CMD_STDERR_BYTES) {
        stderrBuf += chunk.toString().slice(0, MAX_CUSTOM_CMD_STDERR_BYTES - stderrBuf.length);
      }
    });

    const closePromise = new Promise<void>((resolve) => {
      child.once("error", (err) => {
        state.spawnErr = err;
        state.closed = true;
        resolve();
      });
      child.once("close", (code) => {
        state.exitCode = code;
        state.closed = true;
        resolve();
      });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      if (!state.closed && child.pid) {
        void killProcessTree(child.pid, 1500);
      }
    }, this.config.timeoutMs);

    try {
      await closePromise;
    } finally {
      clearTimeout(timer);
      if (!state.closed && child.pid) {
        await killProcessTree(child.pid, 1500);
        await Promise.race([closePromise, new Promise<void>((r) => setTimeout(r, 2000))]);
      }
    }

    if (timedOut) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "timeout",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: `Custom quota command timed out after ${this.config.timeoutMs}ms.`,
      };
    }

    if (state.spawnErr !== null) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "spawn_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: redactCliOutput(state.spawnErr.message).slice(0, 512),
      };
    }

    const parsed = extractJsonObject(stdoutBuf);
    if (state.exitCode !== 0 && !parsed) {
      const safeErr = redactCliOutput(
        stderrBuf.trim() || stdoutBuf.trim() || `Command exited with code ${state.exitCode ?? "null"}`,
      );
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "command_error",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: safeErr.slice(0, 512),
      };
    }

    if (!parsed) {
      return {
        nodeId: ctx.nodeId,
        scope: this.config.scope,
        provider: this.id,
        displayName: this.displayName,
        status: "error",
        source: this.source,
        planType: null,
        reason: "invalid_json",
        windows: [],
        buckets: [],
        extraUsage: null,
        fetchedAt,
        stale: false,
        lastError: "Custom quota command did not output valid JSON on stdout.",
      };
    }

    return parseNousV1QuotaPayload(parsed, meta);
  }
}

export function createCustomQuotaAdapter(
  config: CustomQuotaProviderConfig,
): QuotaProviderAdapter {
  if (config.kind === "http_json") {
    return new GenericHttpQuotaAdapter(config);
  }
  return new GenericCommandQuotaAdapter(config);
}

export async function probeCustomQuotaProvider(
  config: CustomQuotaProviderConfig,
  opts: Partial<QuotaProbeContext> = {},
): Promise<ProviderQuotaReading> {
  const ctx: QuotaProbeContext = {
    nodeId: opts.nodeId ?? (config.scope === "node" && config.nodeId ? config.nodeId : HUB_QUOTA_NODE_ID),
    extraBinDirs: opts.extraBinDirs,
    now: opts.now ?? Date.now,
    lookupExecutable: opts.lookupExecutable ?? findExecutableOnPath,
    execCli: opts.execCli ?? defaultExecQuotaCli,
    spawnProcess: opts.spawnProcess,
    fetchImpl: opts.fetchImpl,
    homeDir: opts.homeDir,
    allowLoopback: opts.allowLoopback,
    allowPrivateNetwork: opts.allowPrivateNetwork,
    networkBoundary: opts.networkBoundary,
    lookupDns: opts.lookupDns,
    profileRoot: opts.profileRoot,
    allowedTokenFileRoots: opts.allowedTokenFileRoots,
    providerConfigs: opts.providerConfigs,
    statBinary: opts.statBinary,
    resolveRealPath: opts.resolveRealPath,
  };
  const adapter = createCustomQuotaAdapter(config);
  return adapter.probe(ctx);
}

export interface ProbeNodeProviderQuotaOptions {
  nodeId: string;
  provider?: string;
  allowManualClaudeOAuth?: boolean;
  skipIfCredentialFingerprintMatches?: string;
  customProviders?: CustomQuotaProviderConfig[];
  extraBinDirs?: string[];
  adapters?: QuotaProviderAdapter[];
  now?: () => number;
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  execCli?: CliExecFn;
  spawnProcess?: typeof spawn;
  fetchImpl?: typeof fetch;
  homeDir?: string;
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  networkBoundary?: CustomQuotaNetworkBoundary;
  lookupDns?: (hostname: string) => Promise<string[]>;
  profileRoot?: string;
  allowedTokenFileRoots?: string[];
  providerConfigs?: Record<string, ProviderQuotaExecutionConfig>;
  statBinary?: (binaryPath: string) => { mtimeMs: number; size: number } | null;
  resolveRealPath?: (binaryPath: string) => string;
}

async function defaultExecQuotaCli(
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  try {
    const resolved = unwrapWindowsCommandShim(binary, { rejectUnwrappedBatch: true });
    const env = resolved.extraEnv ? sanitizeSubprocessEnv(resolved.extraEnv, opts.env) : opts.env;
    const { stdout, stderr } = await execFileAsync(
      resolved.command,
      [...resolved.argsPrefix, ...args],
      {
        timeout: opts.timeoutMs,
        shell: false,
        windowsHide: true,
        env,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" && e.stderr.trim() ? e.stderr : (e.message ?? String(err)),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export async function probeNodeProviderQuota(
  opts: ProbeNodeProviderQuotaOptions,
): Promise<NodeProviderQuotaReport> {
  const nowFn = opts.now ?? Date.now;
  const checkedAt = nowFn();
  const ctx: QuotaProbeContext = {
    nodeId: opts.nodeId,
    extraBinDirs: opts.extraBinDirs,
    now: nowFn,
    lookupExecutable: opts.lookupExecutable ?? findExecutableOnPath,
    execCli: opts.execCli ?? defaultExecQuotaCli,
    spawnProcess: opts.spawnProcess,
    fetchImpl: opts.fetchImpl,
    homeDir: opts.homeDir,
    allowLoopback: opts.allowLoopback,
    allowPrivateNetwork: opts.allowPrivateNetwork,
    networkBoundary: opts.networkBoundary,
    lookupDns: opts.lookupDns,
    profileRoot: opts.profileRoot,
    allowedTokenFileRoots: opts.allowedTokenFileRoots,
    providerConfigs: opts.providerConfigs,
    statBinary: opts.statBinary,
    resolveRealPath: opts.resolveRealPath,
  };

  const targetProvider = opts.provider?.trim().toLowerCase();

  // Opt-in manual Claude OAuth check is ONLY allowed when explicitly targeting "claude"
  if (targetProvider === "claude") {
    if (!opts.allowManualClaudeOAuth) {
      return {
        nodeId: opts.nodeId,
        checkedAt,
        readings: [
          {
            nodeId: opts.nodeId,
            provider: "claude",
            displayName: "Claude",
            status: "passive_waiting",
            source: "passive_session",
            planType: null,
            reason: "manual_oauth_disabled",
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: checkedAt,
            stale: false,
            lastError: null,
          },
        ],
      };
    }
    const reading = await probeClaudeManualOAuthQuota(ctx, {
      skipIfCredentialFingerprintMatches: opts.skipIfCredentialFingerprintMatches,
    });
    return { nodeId: opts.nodeId, checkedAt, readings: [reading] };
  }

  const baseAdapters = opts.adapters ?? createDefaultSafeQuotaAdapters();
  const customAdapters = (opts.customProviders ?? [])
    .filter((cfg) => cfg.enabled || (targetProvider && cfg.id.toLowerCase() === targetProvider))
    .map((cfg) => createCustomQuotaAdapter(cfg));
  const adapters = [...baseAdapters, ...customAdapters];
  const selected = targetProvider
    ? adapters.filter((a) => a.id.toLowerCase() === targetProvider)
    : adapters;

  const settled = await Promise.allSettled(selected.map((adapter) => adapter.probe(ctx)));
  const readings: ProviderQuotaReading[] = settled.map((res, idx) => {
    if (res.status === "fulfilled") {
      return res.value;
    }
    const adapter = selected[idx]!;
    const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
    return {
      nodeId: opts.nodeId,
      provider: adapter.id,
      displayName: adapter.displayName,
      status: "error",
      source: adapter.source,
      planType: null,
      reason: "adapter_exception",
      windows: [],
      buckets: [],
      extraUsage: null,
      fetchedAt: nowFn(),
      stale: false,
      lastError: redactCliOutput(msg).slice(0, 512),
    };
  });
  return {
    nodeId: opts.nodeId,
    checkedAt,
    readings,
  };
}
