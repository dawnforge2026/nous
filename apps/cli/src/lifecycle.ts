import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "@nous/core-engine";
import type { HubLifecycleLauncher } from "@nous/hub";
import {
  executeLifecycleOperation,
  lifecycleLogFilePath,
  lifecycleStatusFilePath,
  listLifecycleStatusFiles,
  readLifecycleStatusFile,
  resolveProfileHealthBaseUrl,
  spawnDetachedLifecycleProcess,
  writeLifecycleStatusFile,
  type ExecuteLifecycleOperationResult,
  type LifecycleServiceController,
} from "@nous/node-runtimes";
import type {
  LifecycleAction,
  LifecycleSourceKind,
  LifecycleStatusFile,
  LifecycleTarget,
  NousProfileConfig,
  PendingLifecycleReportRecord,
} from "@nous/protocol";
import {
  defaultProfilesBaseDir,
  loadCredentialsEnvFile,
  loadProfile,
  profileConfigPath,
  resolveDefaultCliEntry,
} from "./profile-config.js";
import { CLI_VERSION } from "./skills-doc.js";

export const DEFAULT_LIFECYCLE_MAX_BACKUPS = 10;

export function resolveLifecycleMaxBackups(explicit?: number): number {
  if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 1) {
    return explicit;
  }
  const rawEnv = process.env.NOUS_LIFECYCLE_MAX_BACKUPS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number(rawEnv);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_LIFECYCLE_MAX_BACKUPS;
}

/**
 * Prunes older `pre-lifecycle-*` backup directories inside `<profile>/backups/`
 * while preserving the newest `maxBackups` (default 10) and any explicitly preserved paths.
 */
export function pruneLifecycleBackups(
  backupsDir: string,
  opts: { maxBackups?: number; preservePaths?: string[] } = {},
): { kept: string[]; removed: string[] } {
  const absDir = resolve(backupsDir);
  if (!existsSync(absDir)) return { kept: [], removed: [] };

  const maxBackups = resolveLifecycleMaxBackups(opts.maxBackups);
  const preserveSet = new Set((opts.preservePaths ?? []).map((p) => resolve(p)));

  const entries: Array<{ name: string; fullPath: string; sortTs: number }> = [];
  for (const name of readdirSync(absDir)) {
    if (!name.startsWith("pre-lifecycle-")) continue;
    const fullPath = resolve(absDir, name);
    try {
      const st = statSync(fullPath);
      if (!st.isDirectory()) continue;
      let sortTs = st.mtimeMs;
      const manifestPath = join(fullPath, "backup-manifest.json");
      if (existsSync(manifestPath)) {
        try {
          const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as { createdAt?: unknown };
          if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
            sortTs = parsed.createdAt;
          }
        } catch {
          // Ignore malformed manifest and fall back to mtime
        }
      }
      entries.push({ name, fullPath, sortTs });
    } catch {
      // Ignore vanished entries
    }
  }

  // Sort newest first (manifest createdAt / mtime desc, then lexicographical name desc)
  entries.sort((a, b) => b.sortTs - a.sortTs || b.name.localeCompare(a.name));

  const kept: string[] = [];
  const removed: string[] = [];
  for (const entry of entries) {
    if (preserveSet.has(entry.fullPath) || kept.length < maxBackups) {
      kept.push(entry.fullPath);
      continue;
    }
    try {
      rmSync(entry.fullPath, { recursive: true, force: true });
      removed.push(entry.fullPath);
    } catch {
      // Never fail lifecycle operation on best-effort backup retention cleanup
      kept.push(entry.fullPath);
    }
  }

  return { kept, removed };
}

export function resolveDefaultInstallDir(cliEntry: string = resolveDefaultCliEntry()): string {
  const envDir = process.env.NOUS_INSTALL_DIR?.trim();
  if (envDir) return resolve(envDir);
  const absEntry = resolve(cliEntry);
  // Walk up from apps/cli/dist/index.js (or apps/cli/src/index.ts) -> monorepo/runtime root
  const candidate = resolve(dirname(absEntry), "..", "..", "..");
  if (
    existsSync(join(candidate, "package.json")) &&
    (existsSync(join(candidate, "apps")) || existsSync(join(candidate, "packages")))
  ) {
    return candidate;
  }
  return process.cwd();
}

export function upsertLifecycleReportInProfileDb(
  profile: NousProfileConfig,
  params: {
    operationId: string;
    action: LifecycleAction;
    sourceKind: LifecycleSourceKind;
    fromVersion: string;
    targetRef: string;
    originSessionId?: string | null;
    originBotId?: string | null;
    status: "pending" | "succeeded" | "rolled_back" | "failed";
    summaryMd?: string | null;
    logPath?: string | null;
    completedAt?: number | null;
  },
): PendingLifecycleReportRecord | null {
  if (!profile.paths.dbPath || profile.paths.dbPath === ":memory:") {
    return null;
  }
  if (!existsSync(profile.paths.dbPath)) {
    return null;
  }
  const coreDb = new CoreDatabase(profile.paths.dbPath);
  try {
    const orchestrator = new CoreOrchestrator(coreDb, new CoreEventBus());
    return orchestrator.upsertPendingLifecycleReport({
      id: params.operationId,
      action: params.action,
      profile: profile.profile,
      sourceKind: params.sourceKind,
      fromVersion: params.fromVersion,
      targetRef: params.targetRef,
      originSessionId: params.originSessionId ?? null,
      originBotId: params.originBotId ?? null,
      status: params.status,
      summaryMd: params.summaryMd ?? null,
      logPath: params.logPath ?? null,
      completedAt: params.completedAt ?? null,
    });
  } finally {
    coreDb.close();
  }
}

export function readLifecycleReportsFromProfileDb(
  profile: NousProfileConfig,
  opts: { operationId?: string; limit?: number } = {},
): PendingLifecycleReportRecord[] {
  if (!profile.paths.dbPath || profile.paths.dbPath === ":memory:" || !existsSync(profile.paths.dbPath)) {
    return [];
  }
  const coreDb = new CoreDatabase(profile.paths.dbPath);
  try {
    const orchestrator = new CoreOrchestrator(coreDb, new CoreEventBus());
    if (opts.operationId) {
      const one = orchestrator.getPendingLifecycleReport(opts.operationId);
      return one ? [one] : [];
    }
    return orchestrator.listPendingLifecycleReports({ limit: opts.limit ?? 20 });
  } finally {
    coreDb.close();
  }
}

export function buildLifecycleRunnerCliArgs(opts: {
  operationId: string;
  action: LifecycleAction;
  profile: string;
  profilesRoot: string;
  target: LifecycleTarget;
  healthTimeoutSec: number;
  hubBaseUrl?: string;
  fromRelease?: string;
  fromLocal?: string;
  releaseBaseUrl?: string;
  installDir?: string;
  noRollback?: boolean;
  reportSessionId?: string | null;
  reportBotId?: string | null;
}): string[] {
  const args: string[] = [
    "lifecycle",
    opts.action,
    "--profile",
    opts.profile,
    "--profiles-root",
    opts.profilesRoot,
    "--operation-id",
    opts.operationId,
    "--target",
    opts.target,
    "--health-timeout-sec",
    String(opts.healthTimeoutSec),
    "--json",
  ];
  if (opts.hubBaseUrl) {
    args.push("--hub-health-url", opts.hubBaseUrl);
  }
  if (opts.action === "upgrade") {
    if (opts.fromRelease) args.push("--from-release", opts.fromRelease);
    if (opts.fromLocal) args.push("--from-local", opts.fromLocal);
    if (opts.releaseBaseUrl) args.push("--release-base-url", opts.releaseBaseUrl);
    if (opts.installDir) args.push("--install-dir", opts.installDir);
    if (opts.noRollback) args.push("--no-rollback");
  }
  if (opts.reportSessionId) {
    args.push("--report-session", opts.reportSessionId);
  }
  if (opts.reportBotId) {
    args.push("--report-bot", opts.reportBotId);
  }
  return args;
}

/**
 * Builds the `HubLifecycleLauncher` injected into `HubServer` by `startHubRuntime()`,
 * spawning a cross-platform detached `nous lifecycle <action>` process outside the Hub tree.
 */
export function createHubLifecycleLauncher(opts: {
  profilesRoot?: string;
  cliEntry?: string;
  nodeBin?: string;
  installDir?: string;
} = {}): HubLifecycleLauncher {
  const profilesRoot = resolve(opts.profilesRoot ?? defaultProfilesBaseDir());
  const cliEntry = resolve(opts.cliEntry ?? resolveDefaultCliEntry());
  const nodeBin = opts.nodeBin ?? process.execPath;
  const defaultInstallDir = opts.installDir ? resolve(opts.installDir) : resolveDefaultInstallDir(cliEntry);

  return async (req) => {
    const profileCfg = loadProfile(req.profile, profilesRoot);
    const logPath = lifecycleLogFilePath(profileCfg.paths.logsDir, req.operationId);
    const statusPath = lifecycleStatusFilePath(profileCfg.paths.logsDir, req.operationId);
    const now = Date.now();

    writeLifecycleStatusFile(profileCfg.paths.logsDir, {
      operationId: req.operationId,
      action: req.action,
      profile: profileCfg.profile,
      target: req.target,
      sourceKind: req.sourceKind,
      fromVersion: req.fromVersion,
      targetRef: req.targetRef,
      phase: "preparing",
      detached: req.detached,
      originSessionId: req.reportSessionId ?? null,
      originBotId: req.reportBotId ?? null,
      logPath,
      startedAt: now,
      updatedAt: now,
    });

    const args = buildLifecycleRunnerCliArgs({
      operationId: req.operationId,
      action: req.action,
      profile: profileCfg.profile,
      profilesRoot,
      target: req.target,
      healthTimeoutSec: req.healthTimeoutSec,
      hubBaseUrl: req.hubBaseUrl,
      fromRelease: req.fromRelease,
      fromLocal: req.fromLocal,
      releaseBaseUrl: req.releaseBaseUrl,
      installDir: req.installDir ?? defaultInstallDir,
      noRollback: req.noRollback,
      reportSessionId: req.reportSessionId,
      reportBotId: req.reportBotId,
    });

    const spawned = spawnDetachedLifecycleProcess({
      operationId: req.operationId,
      nodeBin,
      cliEntry,
      args,
      logPath,
      cwd: profileCfg.paths.rootDir,
    });

    writeLifecycleStatusFile(profileCfg.paths.logsDir, {
      operationId: req.operationId,
      action: req.action,
      profile: profileCfg.profile,
      target: req.target,
      sourceKind: req.sourceKind,
      fromVersion: req.fromVersion,
      targetRef: req.targetRef,
      phase: "preparing",
      ...(spawned.pid ? { runnerPid: spawned.pid } : {}),
      detached: true,
      strategy: spawned.strategy,
      originSessionId: req.reportSessionId ?? null,
      originBotId: req.reportBotId ?? null,
      logPath,
      startedAt: now,
      updatedAt: Date.now(),
    });

    return {
      detached: true,
      runnerPid: spawned.pid,
      strategy: spawned.strategy,
      logPath,
      statusPath,
      unitName: spawned.unitName,
      taskName: spawned.taskName,
    };
  };
}

export interface RunLifecycleCommandOptions {
  operationId?: string;
  action: LifecycleAction;
  profile?: string;
  profilesRoot?: string;
  target?: LifecycleTarget;
  detached?: boolean;
  fromRelease?: string;
  fromLocal?: string;
  releaseBaseUrl?: string;
  installDir?: string;
  hubHealthUrl?: string;
  token?: string;
  reportSessionId?: string;
  reportBotId?: string;
  healthTimeoutSec?: number;
  pollIntervalMs?: number;
  maxBackups?: number;
  noRollback?: boolean;
  fromVersion?: string;
  cliEntry?: string;
  nodeBin?: string;
  fetchImpl?: typeof fetch;
  serviceController?: LifecycleServiceController;
  verifyStagedVersion?: (stagedDir: string) => Promise<string>;
}

export type RunLifecycleCommandOutput =
  | {
      ok: true;
      mode: "async_handoff";
      detached: true;
      operationId: string;
      action: LifecycleAction;
      profile: string;
      target: LifecycleTarget;
      sourceKind: LifecycleSourceKind;
      fromVersion: string;
      targetRef: string;
      status: "pending";
      runnerPid?: number;
      strategy: string;
      logPath: string;
      statusPath: string;
      unitName?: string;
      taskName?: string;
    }
  | ExecuteLifecycleOperationResult;

export async function runLifecycleCommand(
  opts: RunLifecycleCommandOptions,
): Promise<RunLifecycleCommandOutput> {
  const profileName = opts.profile?.trim() || process.env.NOUS_PROFILE?.trim() || "default";
  const profilesRoot = resolve(opts.profilesRoot ?? defaultProfilesBaseDir());
  const profileCfg = loadProfile(profileName, profilesRoot);
  const credentials = loadCredentialsEnvFile(profileCfg.paths.credentialsFile);
  const apiToken = opts.token?.trim() || credentials.NOUS_API_TOKEN || process.env.NOUS_API_TOKEN;
  const target: LifecycleTarget = opts.target ?? "all";
  const operationId = opts.operationId?.trim() || `lcr_${randomUUID()}`;
  const fromVersion = opts.fromVersion?.trim() || CLI_VERSION;
  const sourceKind: LifecycleSourceKind =
    opts.action === "restart"
      ? "restart_only"
      : opts.fromRelease
        ? "release"
        : "local_dist";
  const targetRef =
    opts.action === "restart"
      ? fromVersion
      : (opts.fromRelease?.trim() || opts.fromLocal?.trim() || fromVersion);
  const healthTimeoutSec = Math.max(1, Math.min(600, Math.trunc(opts.healthTimeoutSec ?? 30)));
  const hubBaseUrl = (opts.hubHealthUrl?.trim() || resolveProfileHealthBaseUrl(profileCfg)).replace(
    /\/+$/,
    "",
  );
  const cliEntry = resolve(opts.cliEntry ?? resolveDefaultCliEntry());
  const installDir = opts.installDir
    ? resolve(opts.installDir)
    : resolveDefaultInstallDir(cliEntry);
  const logPath = lifecycleLogFilePath(profileCfg.paths.logsDir, operationId);
  const statusPath = lifecycleStatusFilePath(profileCfg.paths.logsDir, operationId);

  if (opts.action === "upgrade" && Boolean(opts.fromRelease) === Boolean(opts.fromLocal)) {
    throw new Error("Upgrade requires exactly one of --from-release <vX.Y.Z> or --from-local <dir-or-ref>");
  }

  // Ensure pending report row exists BEFORE detaching OR taking SQLite snapshot
  upsertLifecycleReportInProfileDb(profileCfg, {
    operationId,
    action: opts.action,
    sourceKind,
    fromVersion,
    targetRef,
    originSessionId: opts.reportSessionId ?? null,
    originBotId: opts.reportBotId ?? null,
    status: "pending",
    logPath,
  });

  if (opts.detached) {
    const now = Date.now();
    const args = buildLifecycleRunnerCliArgs({
      operationId,
      action: opts.action,
      profile: profileCfg.profile,
      profilesRoot,
      target,
      healthTimeoutSec,
      hubBaseUrl,
      fromRelease: opts.fromRelease,
      fromLocal: opts.fromLocal,
      releaseBaseUrl: opts.releaseBaseUrl,
      installDir,
      noRollback: opts.noRollback,
      reportSessionId: opts.reportSessionId,
      reportBotId: opts.reportBotId,
    });
    const spawned = spawnDetachedLifecycleProcess({
      operationId,
      nodeBin: opts.nodeBin ?? process.execPath,
      cliEntry,
      args,
      logPath,
      cwd: profileCfg.paths.rootDir,
    });
    writeLifecycleStatusFile(profileCfg.paths.logsDir, {
      operationId,
      action: opts.action,
      profile: profileCfg.profile,
      target,
      sourceKind,
      fromVersion,
      targetRef,
      phase: "preparing",
      ...(spawned.pid ? { runnerPid: spawned.pid } : {}),
      detached: true,
      strategy: spawned.strategy,
      originSessionId: opts.reportSessionId ?? null,
      originBotId: opts.reportBotId ?? null,
      logPath,
      startedAt: now,
      updatedAt: Date.now(),
    });
    return {
      ok: true,
      mode: "async_handoff",
      detached: true,
      operationId,
      action: opts.action,
      profile: profileCfg.profile,
      target,
      sourceKind,
      fromVersion,
      targetRef,
      status: "pending",
      runnerPid: spawned.pid,
      strategy: spawned.strategy,
      logPath,
      statusPath,
      unitName: spawned.unitName,
      taskName: spawned.taskName,
    };
  }

  const result = await executeLifecycleOperation({
    operationId,
    action: opts.action,
    profile: profileCfg,
    profileConfigPath: profileConfigPath(profileCfg.profile, profilesRoot),
    target,
    fromVersion,
    fromRelease: opts.fromRelease,
    fromLocal: opts.fromLocal,
    releaseBaseUrl: opts.releaseBaseUrl,
    installDir,
    hubBaseUrl,
    apiToken,
    originSessionId: opts.reportSessionId ?? null,
    originBotId: opts.reportBotId ?? null,
    healthTimeoutSec,
    pollIntervalMs: opts.pollIntervalMs,
    noRollback: opts.noRollback,
    detached: false,
    nodeBin: opts.nodeBin,
    fetchImpl: opts.fetchImpl,
    serviceController: opts.serviceController,
    verifyStagedVersion: opts.verifyStagedVersion,
    onReportUpdate: (update) => {
      upsertLifecycleReportInProfileDb(profileCfg, {
        operationId: update.operationId,
        action: opts.action,
        sourceKind,
        fromVersion,
        targetRef,
        originSessionId: opts.reportSessionId ?? null,
        originBotId: opts.reportBotId ?? null,
        status: update.status,
        summaryMd: update.summaryMd ?? null,
        logPath: update.logPath ?? logPath,
        completedAt: update.completedAt ?? null,
      });
    },
  });

  if (result.backupDir) {
    pruneLifecycleBackups(join(profileCfg.paths.rootDir, "backups"), {
      maxBackups: opts.maxBackups,
      preservePaths: [result.backupDir],
    });
  }

  return result;
}

export async function runLifecycleStatusCommand(opts: {
  operationId?: string;
  profile?: string;
  profilesRoot?: string;
  localOnly?: boolean;
  limit?: number;
  fetchFromHub?: (path: string) => Promise<unknown>;
}): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 20)));
  if (!opts.localOnly && opts.fetchFromHub) {
    const qs = new URLSearchParams();
    if (opts.operationId) qs.set("operationId", opts.operationId);
    qs.set("limit", String(limit));
    try {
      return await opts.fetchFromHub(`/api/v1/lifecycle/status?${qs.toString()}`);
    } catch (err) {
      // Only fall back to local files/DB when Hub is unreachable (e.g. restarting mid-upgrade);
      // preserve explicit HTTP 404 / 401 errors when Hub responded!
      const msg = err instanceof Error ? err.message : String(err);
      if (/^HTTP (?:400|401|403|404)\b/.test(msg)) {
        throw err;
      }
    }
  }

  const profileName = opts.profile?.trim() || process.env.NOUS_PROFILE?.trim() || "default";
  const profilesRoot = resolve(opts.profilesRoot ?? defaultProfilesBaseDir());
  const profileCfg = loadProfile(profileName, profilesRoot);

  if (opts.operationId) {
    const reports = readLifecycleReportsFromProfileDb(profileCfg, { operationId: opts.operationId });
    const statusFile = readLifecycleStatusFile(profileCfg.paths.logsDir, opts.operationId);
    if (reports.length === 0 && !statusFile) {
      throw new Error(`LIFECYCLE_OPERATION_NOT_FOUND: Unknown lifecycle operation "${opts.operationId}"`);
    }
    return {
      ok: true,
      source: "local",
      profile: profileCfg.profile,
      currentVersion: CLI_VERSION,
      operation: reports[0] ?? null,
      statusFile,
    };
  }

  const reports = readLifecycleReportsFromProfileDb(profileCfg, { limit });
  const diskFiles = listLifecycleStatusFiles(profileCfg.paths.logsDir, limit);
  const diskById = new Map<string, LifecycleStatusFile>(diskFiles.map((f) => [f.operationId, f]));
  const seen = new Set<string>();
  const operations: Array<{
    operationId: string;
    report: PendingLifecycleReportRecord | null;
    statusFile: LifecycleStatusFile | null;
  }> = [];

  for (const report of reports) {
    seen.add(report.id);
    operations.push({
      operationId: report.id,
      report,
      statusFile: diskById.get(report.id) ?? readLifecycleStatusFile(profileCfg.paths.logsDir, report.id),
    });
  }
  for (const statusFile of diskFiles) {
    if (seen.has(statusFile.operationId)) continue;
    operations.push({
      operationId: statusFile.operationId,
      report: null,
      statusFile,
    });
  }

  return {
    ok: true,
    source: "local",
    profile: profileCfg.profile,
    currentVersion: CLI_VERSION,
    operations: operations.slice(0, limit),
  };
}
