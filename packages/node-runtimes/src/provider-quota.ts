import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  NodeProviderQuotaReport,
  ProviderQuotaReading,
  QuotaBucket,
  QuotaDataSource,
  QuotaExtraUsage,
  QuotaWindow,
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

export interface QuotaProbeContext {
  nodeId: string;
  extraBinDirs?: string[];
  now: () => number;
  lookupExecutable: (name: string, extraDirs?: string[]) => string | null;
  execCli: CliExecFn;
  spawnProcess?: typeof spawn;
  fetchImpl?: typeof fetch;
  homeDir?: string;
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

  return {
    nodeId,
    provider: "antigravity",
    displayName: "Antigravity",
    status: buckets.length > 0 || windows.length > 0 ? "ok" : "unavailable",
    source: "official_cli",
    planType,
    reason: buckets.length > 0 || windows.length > 0 ? null : "empty_usage_response",
    windows,
    buckets,
    extraUsage: null,
    fetchedAt,
    stale: false,
    staleReason: null,
    lastError: null,
    cooldownUntilMs: null,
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

    const env = sanitizeSubprocessEnv(process.env, {
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });

    const verRes = await ctx.execCli(agyBin, ["--version"], {
      timeoutMs: 6_000,
      env,
    });
    const version = extractSemverString(verRes.stdout || verRes.stderr);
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

  return {
    nodeId,
    provider: "codex",
    displayName: "Codex",
    status: windows.length > 0 || extraUsage !== null ? "ok" : "unavailable",
    source: "official_rpc",
    planType,
    reason: windows.length > 0 || extraUsage !== null ? null : "no_rate_limits",
    windows,
    buckets: [],
    extraUsage,
    fetchedAt,
    stale: false,
    lastError: null,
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

    const spawnFn = ctx.spawnProcess ?? spawn;
    const resolved = unwrapWindowsCommandShim(codexBin, { rejectUnwrappedBatch: true });
    const args = [
      ...resolved.argsPrefix,
      "-c",
      "approval_policy=on-request",
      "-c",
      "features.plugins=false",
      "app-server",
    ];
    const env = sanitizeSubprocessEnv(process.env, {
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });

    const child = spawnFn(resolved.command, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env,
    });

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

      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);

      const rlRes = await sendRpc(2, "account/rateLimits/read", {}, CODEX_RPC_READ_TIMEOUT_MS);
      if (rlRes.error) {
        const errRec = asRecord(rlRes.error);
        const msg = redactCliOutput(String(errRec?.message ?? "account/rateLimits/read failed"));
        const isApiKey = /api[\s_-]?key|usage[\s_-]?based|billing/i.test(msg);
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

async function readLocalClaudeOAuthCredential(homeDir: string): Promise<LocalClaudeOAuthCredential | null> {
  // 1. Check ~/.claude/.credentials.json
  const credPath = join(homeDir, ".claude", ".credentials.json");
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

  // 2. macOS Keychain fallback (strictly in-memory, never logged or returned)
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeout: 5_000, shell: false },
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

  return {
    nodeId,
    provider: "claude",
    displayName: "Claude",
    status: windows.length > 0 || buckets.length > 0 ? "ok" : "unavailable",
    source: "manual_oauth",
    planType: typeof root.plan_type === "string" ? root.plan_type : null,
    reason: windows.length > 0 || buckets.length > 0 ? null : "empty_usage_response",
    windows,
    buckets,
    extraUsage,
    fetchedAt,
    stale: false,
    lastError: null,
    httpStatus: 200,
    ...(credentialFingerprint ? { credentialFingerprint } : {}),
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
  const cred = await readLocalClaudeOAuthCredential(home);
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

export interface ProbeNodeProviderQuotaOptions {
  nodeId: string;
  provider?: string;
  allowManualClaudeOAuth?: boolean;
  skipIfCredentialFingerprintMatches?: string;
  extraBinDirs?: string[];
  adapters?: QuotaProviderAdapter[];
  now?: () => number;
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  execCli?: CliExecFn;
  spawnProcess?: typeof spawn;
  fetchImpl?: typeof fetch;
  homeDir?: string;
}

async function defaultExecQuotaCli(
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const resolved = unwrapWindowsCommandShim(binary, { rejectUnwrappedBatch: true });
  try {
    const { stdout, stderr } = await execFileAsync(
      resolved.command,
      [...resolved.argsPrefix, ...args],
      {
        timeout: opts.timeoutMs,
        shell: false,
        env: opts.env,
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

  const adapters = opts.adapters ?? createDefaultSafeQuotaAdapters();
  const selected = targetProvider
    ? adapters.filter((a) => a.id.toLowerCase() === targetProvider)
    : adapters;

  const readings = await Promise.all(selected.map((adapter) => adapter.probe(ctx)));
  return {
    nodeId: opts.nodeId,
    checkedAt,
    readings,
  };
}
