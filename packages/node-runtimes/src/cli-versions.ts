import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type {
  CliInstallSource,
  CliUpdatePlan,
  CliUpdateResult,
  CliVersionEntry,
  NodeCliVersionsReport,
  Platform,
} from "@nous/protocol";
import { readInstalledNpmPackageVersion } from "./doctor.js";
import {
  currentArch,
  currentPlatform,
  findExecutableOnPath,
  resolveBundledToolBinDirs,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export const CLI_VERSION_CACHE_TTL_MS = 10 * 60_000;
export const CLI_VERSION_PROBE_CONCURRENCY = 3;
export const CLI_VERSION_PROBE_TIMEOUT_MS = 6_000;
export const CLI_UPDATE_TIMEOUT_MS = 120_000;

const SECRET_INLINE_PATTERNS: ReadonlyArray<{ re: RegExp; replace: string }> = [
  { re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replace: "$1 [REDACTED]" },
  { re: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}\b/gi, replace: "$1 [REDACTED]" },
  {
    re: /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie|X-API-Key|X-Auth-Token)\s*[:=]\s*[^\r\n,}"']+/gi,
    replace: "$1: [REDACTED]",
  },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g, replace: "[REDACTED]" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replace: "[REDACTED]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: "[REDACTED]" },
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|secret|token|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;}\]]+)/gi,
    replace: "$1=[REDACTED]",
  },
];

export function redactCliOutput(input: string): string {
  let out = input;
  for (const { re, replace } of SECRET_INLINE_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

/**
 * Extracts and parses a semver string from raw CLI output or release tags
 * (e.g. "v1.5.22", "rust-v0.126.0", "1.0.51 (Claude Code)", "codex-cli 0.126.1").
 */
export function extractSemverString(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^rust-v/i, "").replace(/^v(?=\d)/i, "");
  const match = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\b/.exec(cleaned);
  return match?.[1] ?? null;
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const str = extractSemverString(raw);
  if (!str) return null;
  const [core = "", pre = ""] = str.split("-", 2);
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const major = Number.parseInt(parts[0]!, 10);
  const minor = Number.parseInt(parts[1]!, 10);
  const patch = Number.parseInt(parts[2]!, 10);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  const prerelease = pre ? pre.split(".").filter(Boolean) : [];
  return { major, minor, patch, prerelease, raw: str };
}

/**
 * Standard SemVer 2.0.0 comparator: returns -1 if a < b, 0 if equal, 1 if a > b, or null if unparseable.
 */
export function compareSemver(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA) ? Number.parseInt(idA, 10) : null;
    const numB = /^\d+$/.test(idB) ? Number.parseInt(idB, 10) : null;
    if (numA !== null && numB !== null) {
      return numA < numB ? -1 : 1;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

export interface DetectedInstallSource {
  installSource: CliInstallSource;
  caskName?: string;
  npmPackage?: string;
}

/**
 * Classifies how an agent CLI was installed from its resolved `realPath` (falling back to `binaryPath`).
 */
export function detectCliInstallSource(
  cliId: string,
  binaryPath: string | null | undefined,
  realPath: string | null | undefined,
): DetectedInstallSource {
  const norm = (realPath || binaryPath || "").replace(/\\/g, "/");
  const lower = norm.toLowerCase();

  if (!norm) {
    return { installSource: "unknown" };
  }

  if (cliId === "claude") {
    const caskMatch = /\/caskroom\/(claude-code(?:@latest)?)(?:\/|$)/i.exec(norm);
    if (caskMatch?.[1]) {
      return { installSource: "homebrew_cask", caskName: caskMatch[1].toLowerCase() };
    }
    if (/\/cellar\/claude-code(?:\/|$)/i.test(norm)) {
      return { installSource: "homebrew_formula" };
    }
    if (lower.includes("/winget/packages/anthropic.claudecode_")) {
      return { installSource: "winget" };
    }
    if (lower.includes("/node_modules/") || lower.includes("@anthropic-ai/claude-code")) {
      return { installSource: "npm_global", npmPackage: "@anthropic-ai/claude-code" };
    }
    return { installSource: "native" };
  }

  if (cliId === "codex") {
    const caskMatch = /\/caskroom\/(codex(?:@latest)?)(?:\/|$)/i.exec(norm);
    if (caskMatch?.[1]) {
      return { installSource: "homebrew_cask", caskName: caskMatch[1].toLowerCase() };
    }
    if (/\/cellar\/codex(?:\/|$)/i.test(norm)) {
      return { installSource: "homebrew_formula" };
    }
    if (lower.includes("/winget/packages/openai.codex_")) {
      return { installSource: "winget" };
    }
    if (lower.includes("/node_modules/@openai/codex") || lower.includes("/node_modules/")) {
      return { installSource: "npm_global", npmPackage: "@openai/codex" };
    }
    return { installSource: "native" };
  }

  if (cliId === "agy") {
    return { installSource: "native" };
  }

  if (cliId === "claude-agent-acp") {
    return {
      installSource: "acp_package",
      npmPackage: "@agentclientprotocol/claude-agent-acp",
    };
  }

  if (cliId === "codex-acp") {
    return {
      installSource: "acp_package",
      npmPackage: "@agentclientprotocol/codex-acp",
    };
  }

  return { installSource: "unknown" };
}

/**
 * Produces the safe update plan (either a runnable native updater or a copyable package-manager command).
 */
export function buildCliUpdatePlan(input: {
  cliId: string;
  installSource: CliInstallSource;
  installedVersion: string | null;
  binaryPath?: string | null;
  caskName?: string;
  npmPackage?: string;
  platform?: Platform;
}): CliUpdatePlan | null {
  const { cliId, installSource, installedVersion, binaryPath, caskName, npmPackage } = input;

  if (cliId === "agy") {
    return {
      runnable: true,
      command: "agy update",
      execCommand: binaryPath ?? "agy",
      execArgs: ["update"],
    };
  }

  if (cliId === "claude") {
    if (installSource === "homebrew_cask") {
      const cask = caskName || "claude-code";
      return {
        runnable: false,
        command: `brew upgrade --cask ${cask}`,
        execArgs: [],
        note: "Installed via Homebrew Cask; run in terminal to upgrade cleanly.",
      };
    }
    if (installSource === "homebrew_formula") {
      return {
        runnable: false,
        command: "brew upgrade claude-code",
        execArgs: [],
      };
    }
    if (installSource === "npm_global") {
      return {
        runnable: false,
        command: "npm install -g @anthropic-ai/claude-code@latest",
        execArgs: [],
        note: "Installed via npm global; run in terminal to upgrade.",
      };
    }
    if (installSource === "winget") {
      return {
        runnable: false,
        command: "winget upgrade --id Anthropic.ClaudeCode -e",
        execArgs: [],
        note: "Installed via Winget; run in terminal to upgrade.",
      };
    }
    return {
      runnable: true,
      command: "claude update",
      execCommand: binaryPath ?? "claude",
      execArgs: ["update"],
    };
  }

  if (cliId === "codex") {
    if (installSource === "homebrew_cask") {
      const cask = caskName || "codex";
      return {
        runnable: false,
        command: `brew upgrade --cask ${cask}`,
        execArgs: [],
        note: "Installed via Homebrew Cask; run in terminal to upgrade.",
      };
    }
    if (installSource === "homebrew_formula") {
      return {
        runnable: false,
        command: "brew upgrade codex",
        execArgs: [],
      };
    }
    if (installSource === "npm_global") {
      return {
        runnable: false,
        command: "npm install -g @openai/codex@latest",
        execArgs: [],
        note: "Installed via npm global; run in terminal to upgrade.",
      };
    }
    if (installSource === "winget") {
      return {
        runnable: false,
        command: "winget upgrade --id OpenAI.Codex -e",
        execArgs: [],
        note: "Installed via Winget; run in terminal to upgrade.",
      };
    }
    const supportsSelfUpdate =
      installedVersion !== null && (compareSemver(installedVersion, "0.126.0") ?? -1) >= 0;
    if (supportsSelfUpdate) {
      return {
        runnable: true,
        command: "codex update",
        execCommand: binaryPath ?? "codex",
        execArgs: ["update"],
      };
    }
    return {
      runnable: false,
      command: "codex update",
      execArgs: [],
      note: "Self-update (`codex update`) requires Codex CLI >= 0.126.0; upgrade via GitHub Releases first.",
    };
  }

  if (cliId === "claude-agent-acp" || cliId === "codex-acp") {
    const pkg =
      npmPackage ??
      (cliId === "claude-agent-acp"
        ? "@agentclientprotocol/claude-agent-acp"
        : "@agentclientprotocol/codex-acp");
    return {
      runnable: false,
      command: `npm install -g ${pkg}@latest`,
      execArgs: [],
      note: "Managed ACP adapter package; upgrade via npm or `nous doctor --sync`.",
    };
  }

  return null;
}

export function isInstallDirWritable(targetPath: string | null | undefined): boolean {
  if (!targetPath) return false;
  try {
    accessSync(dirname(targetPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectLinuxLibc(): "glibc" | "musl" | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    if (report?.header) {
      return report.header.glibcVersionRuntime ? "glibc" : "musl";
    }
  } catch {
    // ignore
  }
  return "glibc";
}

interface CachedVersionProbe {
  fingerprint: string;
  installedVersion: string | null;
  rawVersionOutput: string | null;
  probeError: string | null;
  checkedAt: number;
}

export class CliVersionProbeCache {
  private readonly entries = new Map<string, CachedVersionProbe>();

  constructor(private readonly ttlMs: number = CLI_VERSION_CACHE_TTL_MS) {}

  public get(cliId: string, fingerprint: string, now = Date.now()): CachedVersionProbe | null {
    const hit = this.entries.get(cliId);
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) return null;
    if (now - hit.checkedAt >= this.ttlMs) {
      this.entries.delete(cliId);
      return null;
    }
    return hit;
  }

  public set(cliId: string, entry: CachedVersionProbe): void {
    this.entries.set(cliId, entry);
  }

  public invalidate(cliId?: string): void {
    if (cliId) {
      this.entries.delete(cliId);
    } else {
      this.entries.clear();
    }
  }
}

const defaultProbeCache = new CliVersionProbeCache();

export function invalidateCliVersionCache(cliId?: string): void {
  defaultProbeCache.invalidate(cliId);
}

export interface CliExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type CliExecFn = (
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<CliExecResult>;

async function defaultExecCli(
  binary: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<CliExecResult> {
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

async function runWithConcurrencyLimit<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  const safeLimit = Math.max(1, limit);
  const results = new Array<T>(tasks.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < tasks.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await tasks[idx]!();
    }
  }

  const workers = Array.from({ length: Math.min(safeLimit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

interface AgentCliSpec {
  id: "agy" | "claude" | "codex";
  displayName: string;
  binName: string;
  providerId: string;
}

const AGENT_CLI_SPECS: readonly AgentCliSpec[] = [
  { id: "agy", displayName: "Antigravity CLI", binName: "agy", providerId: "agy-acp" },
  { id: "claude", displayName: "Claude Code", binName: "claude", providerId: "claude-acp" },
  { id: "codex", displayName: "Codex CLI", binName: "codex", providerId: "codex-acp" },
];

const ACP_ADAPTER_SPECS: ReadonlyArray<{
  id: "claude-agent-acp" | "codex-acp";
  displayName: string;
  pkgName: string;
  providerId: string;
}> = [
  {
    id: "claude-agent-acp",
    displayName: "Claude Agent ACP",
    pkgName: "@agentclientprotocol/claude-agent-acp",
    providerId: "claude-acp",
  },
  {
    id: "codex-acp",
    displayName: "Codex ACP",
    pkgName: "@agentclientprotocol/codex-acp",
    providerId: "codex-acp",
  },
];

export interface ProbeLocalCliVersionsOptions {
  force?: boolean;
  extraBinDirs?: string[];
  npmToolsDir?: string;
  platform?: Platform;
  arch?: "x64" | "arm64";
  libc?: "glibc" | "musl";
  cache?: CliVersionProbeCache;
  now?: () => number;
  lookupExecutable?: (name: string, extraDirs?: string[]) => string | null;
  resolveRealPath?: (p: string) => string;
  statFile?: (p: string) => { mtimeMs: number; size: number };
  checkWritable?: (p: string) => boolean;
  execCli?: CliExecFn;
  readNpmPackage?: (
    pkgName: string,
    opts: { npmToolsDir?: string; extraBinDirs?: string[] },
  ) => { version: string; path: string } | null;
}

function buildProbeEnv(): NodeJS.ProcessEnv {
  return sanitizeSubprocessEnv(process.env, {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
  });
}

function computeBinaryFingerprint(
  realPath: string,
  statFn: (p: string) => { mtimeMs: number; size: number },
): string {
  try {
    const st = statFn(realPath);
    return `${realPath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return `${realPath}:0:0`;
  }
}

export async function probeLocalCliVersions(
  opts: ProbeLocalCliVersionsOptions = {},
): Promise<NodeCliVersionsReport> {
  const nowFn = opts.now ?? Date.now;
  const checkedAt = nowFn();
  const platform = opts.platform ?? currentPlatform();
  const arch = opts.arch ?? currentArch();
  const libc = opts.libc ?? (platform === "linux" ? detectLinuxLibc() : undefined);
  const cache = opts.cache ?? defaultProbeCache;
  const searchDirs = resolveBundledToolBinDirs({ extraDirs: opts.extraBinDirs });
  const lookup = opts.lookupExecutable ?? findExecutableOnPath;
  const resolveReal =
    opts.resolveRealPath ??
    ((p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    });
  const statFn =
    opts.statFile ??
    ((p: string) => {
      const st = statSync(p);
      return { mtimeMs: st.mtimeMs, size: st.size };
    });
  const checkWritable = opts.checkWritable ?? isInstallDirWritable;
  const execCli = opts.execCli ?? defaultExecCli;
  const readNpm = opts.readNpmPackage ?? readInstalledNpmPackageVersion;

  let allCached = true;
  let anyProbed = false;

  const tasks = AGENT_CLI_SPECS.map((spec) => async (): Promise<CliVersionEntry> => {
    const binaryPath = lookup(spec.binName, searchDirs);
    if (!binaryPath) {
      return {
        id: spec.id,
        displayName: spec.displayName,
        category: "agent_cli",
        providerId: spec.providerId,
        installed: false,
        installedVersion: null,
        rawVersionOutput: null,
        latestVersion: null,
        status: "not_installed",
        installSource: "unknown",
        binaryPath: null,
        realPath: null,
        writable: false,
        updatePlan: null,
        checkedAt,
        lookupError: null,
        probeError: null,
      };
    }

    anyProbed = true;
    const realPath = resolveReal(binaryPath);
    const detected = detectCliInstallSource(spec.id, binaryPath, realPath);
    const writable = checkWritable(realPath);
    const fingerprint = computeBinaryFingerprint(realPath, statFn);

    let installedVersion: string | null = null;
    let rawVersionOutput: string | null = null;
    let probeError: string | null = null;
    let entryCheckedAt = checkedAt;

    const cached = opts.force ? null : cache.get(spec.id, fingerprint, checkedAt);
    if (cached) {
      installedVersion = cached.installedVersion;
      rawVersionOutput = cached.rawVersionOutput;
      probeError = cached.probeError;
      entryCheckedAt = cached.checkedAt;
    } else {
      allCached = false;
      const res = await execCli(binaryPath, ["--version"], {
        timeoutMs: CLI_VERSION_PROBE_TIMEOUT_MS,
        env: buildProbeEnv(),
      });
      const firstLine = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? "";
      rawVersionOutput = firstLine ? redactCliOutput(firstLine).slice(0, 256) : null;
      installedVersion = extractSemverString(rawVersionOutput);
      if (res.exitCode !== 0 && !installedVersion) {
        probeError = redactCliOutput(res.stderr.trim() || `Exit code ${res.exitCode ?? "unknown"}`).slice(
          0,
          256,
        );
      }
      cache.set(spec.id, {
        fingerprint,
        installedVersion,
        rawVersionOutput,
        probeError,
        checkedAt,
      });
    }

    const updatePlan = buildCliUpdatePlan({
      cliId: spec.id,
      installSource: detected.installSource,
      installedVersion,
      binaryPath,
      caskName: detected.caskName,
      npmPackage: detected.npmPackage,
      platform,
    });

    return {
      id: spec.id,
      displayName: spec.displayName,
      category: "agent_cli",
      providerId: spec.providerId,
      installed: true,
      installedVersion,
      rawVersionOutput,
      latestVersion: null,
      status: probeError && !installedVersion ? "error" : "unknown",
      installSource: detected.installSource,
      ...(detected.caskName ? { caskName: detected.caskName } : {}),
      ...(detected.npmPackage ? { npmPackage: detected.npmPackage } : {}),
      binaryPath,
      realPath,
      writable,
      updatePlan,
      checkedAt: entryCheckedAt,
      lookupError: null,
      probeError,
    };
  });

  const agentEntries = await runWithConcurrencyLimit(tasks, CLI_VERSION_PROBE_CONCURRENCY);

  const acpEntries: CliVersionEntry[] = [];
  for (const spec of ACP_ADAPTER_SPECS) {
    const pkg = readNpm(spec.pkgName, {
      npmToolsDir: opts.npmToolsDir,
      extraBinDirs: searchDirs,
    });
    if (!pkg) continue;
    const writable = checkWritable(pkg.path);
    acpEntries.push({
      id: spec.id,
      displayName: spec.displayName,
      category: "acp_adapter",
      providerId: spec.providerId,
      installed: true,
      installedVersion: extractSemverString(pkg.version) ?? pkg.version,
      rawVersionOutput: pkg.version,
      latestVersion: null,
      status: "unknown",
      installSource: "acp_package",
      npmPackage: spec.pkgName,
      binaryPath: pkg.path,
      realPath: pkg.path,
      writable,
      updatePlan: buildCliUpdatePlan({
        cliId: spec.id,
        installSource: "acp_package",
        installedVersion: pkg.version,
        npmPackage: spec.pkgName,
        platform,
      }),
      checkedAt,
      lookupError: null,
      probeError: null,
    });
  }

  return {
    platform,
    arch,
    ...(libc ? { libc } : {}),
    status: "ok",
    checkedAt,
    cached: anyProbed && allCached && !opts.force,
    entries: [...agentEntries, ...acpEntries],
    outdatedCount: 0,
    error: null,
  };
}

export interface RunLocalCliUpdateOptions extends ProbeLocalCliVersionsOptions {
  cli: string;
}

/**
 * Executes an owner-approved native self-update (`agy update`, `claude update`, `codex update`)
 * only after confirming `runnable === true` and `writable === true`, invalidates cache, and re-probes `--version`.
 */
export async function runLocalCliUpdate(
  opts: RunLocalCliUpdateOptions,
): Promise<CliUpdateResult> {
  const nowFn = opts.now ?? Date.now;
  const cache = opts.cache ?? defaultProbeCache;
  const execCli = opts.execCli ?? defaultExecCli;
  const cliId = opts.cli.trim();

  const before = await probeLocalCliVersions({ ...opts, force: true });
  const entry = before.entries.find((e) => e.id === cliId);

  if (!entry || !entry.installed) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: null,
      newVersion: null,
      verified: false,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: `CLI "${cliId}" is not installed on this node.`,
      updatedAt: nowFn(),
    };
  }

  if (!entry.updatePlan?.runnable || !entry.updatePlan.execCommand) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: entry.installedVersion,
      newVersion: entry.installedVersion,
      verified: false,
      command: entry.updatePlan?.command,
      stdout: "",
      stderr: "",
      exitCode: null,
      error:
        entry.updatePlan?.note ??
        `CLI "${cliId}" (${entry.installSource}) must be updated manually via: ${entry.updatePlan?.command ?? "package manager"}`,
      updatedAt: nowFn(),
    };
  }

  if (!entry.writable) {
    return {
      ok: false,
      cli: cliId,
      previousVersion: entry.installedVersion,
      newVersion: entry.installedVersion,
      verified: false,
      command: entry.updatePlan.command,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: `Install directory for "${cliId}" is not writable by the current node user.`,
      updatedAt: nowFn(),
    };
  }

  const updateEnv = sanitizeSubprocessEnv(process.env, {
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
  });
  const res = await execCli(entry.updatePlan.execCommand, entry.updatePlan.execArgs, {
    timeoutMs: CLI_UPDATE_TIMEOUT_MS,
    env: updateEnv,
  });

  cache.invalidate(cliId);
  const after = await probeLocalCliVersions({ ...opts, force: true });
  const afterEntry = after.entries.find((e) => e.id === cliId);
  const newVersion = afterEntry?.installedVersion ?? null;
  const verified = res.exitCode === 0 && Boolean(newVersion);

  return {
    ok: res.exitCode === 0,
    cli: cliId,
    previousVersion: entry.installedVersion,
    newVersion,
    verified,
    command: entry.updatePlan.command,
    stdout: redactCliOutput(res.stdout).slice(0, 8192),
    stderr: redactCliOutput(res.stderr).slice(0, 8192),
    exitCode: res.exitCode,
    error:
      res.exitCode === 0
        ? null
        : redactCliOutput(res.stderr.trim() || `Update failed with exit code ${res.exitCode ?? 1}`).slice(
            0,
            512,
          ),
    updatedAt: nowFn(),
  };
}
